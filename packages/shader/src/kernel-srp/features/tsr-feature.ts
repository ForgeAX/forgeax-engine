import { deriveGroup0LayoutFromWgsl } from '../../kernel/features-wgsl/tsr.js';
import { getRegisteredSceneVelocitySource } from './scene-velocity-feature';
// Multi-pass Temporal Super Resolution (TSR) KernelRenderFeature for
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
  TSR_ANALYZE_NO_ATOMICS_WGSL,
  TSR_ANALYZE_WGSL,
  TSR_CLAMP_FRAGMENT_WGSL,
  TSR_CLAMP_WGSL,
  TSR_CLEAR_PREV_WGSL,
  TSR_COMPOSE_TRANSLUCENCY_FRAGMENT_WGSL,
  TSR_COMPOSE_TRANSLUCENCY_WGSL,
  TSR_DILATE_FRAGMENT_VELOCITY_WGSL,
  TSR_DILATE_NO_ATOMICS_VELOCITY_WGSL,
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
  TSR_RECONSTRUCT_HALF_NO_ATOMICS_WGSL,
  TSR_RECONSTRUCT_HALF_WGSL,
  TSR_RECONSTRUCT_LEAN_HALF_NO_ATOMICS_WGSL,
  TSR_RECONSTRUCT_LEAN_HALF_WGSL,
  TSR_RECONSTRUCT_LEAN_NO_ATOMICS_WGSL,
  TSR_RECONSTRUCT_LEAN_WGSL,
  TSR_RECONSTRUCT_NO_ATOMICS_WGSL,
  TSR_RECONSTRUCT_WGSL,
  TSR_REJECT_FRAGMENT_WGSL,
  TSR_REJECT_NO_ATOMICS_WGSL,
  TSR_REJECT_WGSL,
  TSR_RESOLVE_FRAGMENT_WGSL,
  TSR_RESOLVE_HALF_WGSL,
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
  KernelGraphImportedTextureDesc,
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
import { kernelMat4Invert, projectionFar, resolveRenderScaledExtent } from '../math.js';
import { TemporalHistoryPool, type TemporalHistorySlot } from '../temporal-history.js';
import type { KernelStandardCameraInput, KernelStandardPipelineFrame } from '../types.js';
import {
  SCENE_COVERAGE_EXTRA_KEY,
  SCENE_SECONDARY_REACTIVITY_EXTRA_KEY,
  SCENE_VELOCITY_EXTRA_KEY,
  SCENE_VELOCITY_VIEW_BYTES,
} from './scene-velocity-feature.js';
import {
  createTemporalViewHistorySnapshot,
  deriveTemporalViewEvaluationInput,
  evaluateTemporalViewResetReason,
  type TaaSceneVelocitySource,
  type TemporalViewEvaluationInput,
  type TemporalViewHistorySnapshot,
  type TemporalViewResetReason,
} from './taa-feature.js';
import {
  type TsrAtomicOcclusionInspection,
  TsrTransientAtomicBuffersController,
} from './tsr-atomic-buffers.js';
import {
  buildTsrResidentTextureLifecycleInspection,
  computeTsrHistoryBudget,
  resolveTsrInitialRuntimeConfig,
  type TsrDiagnosticCaptureConfig,
  TsrDiagnosticCaptureController,
  type TsrDiagnosticCaptureStatus,
  type TsrHistoryBudgetInspection,
  type TsrResidentTextureLifecycleInspection,
} from './tsr-feature-diagnostics.js';
import {
  TSR_ANALYSIS_TARGETS,
  TSR_MOIRE_TARGETS,
  tsrHistoryDescriptors,
  tsrInputSize,
} from './tsr-graph-targets.js';
import {
  buildTsrStructuralTopologyKey,
  packTsrSecondaryAndQualityWord,
  resolveEffectiveSpatialAaQuality,
  resolveTsrEffectiveHistoryScale,
  spatialAaQualityToIterations,
  type TsrHistoryScaleDowngradeReason,
  type TsrHistoryUpdateQuality,
  type TsrQualityPreset,
  type TsrRejectionAntiAliasingQuality,
} from './tsr-history-quota.js';
import {
  buildTsrResurrectionInspection,
  commitPendingTsrViewState,
  computeTsrRollingIndexCount,
  createTsrResurrectionSlot,
  destroyStagedResurrectionTextures,
  destroyTsrResurrectionSlot,
  discardPendingTsrViewState,
  ensureTsrResurrectionSlotTextures,
  type PendingTsrFrameCommit,
  type PendingTsrResurrectionStore,
  packTsrTranslucencyConfigParams,
  selectTsrResurrectionRollingFrame,
  TSR_SEPARATE_OPAQUE_COLOR_EXTRA_KEY,
  TSR_SEPARATE_TRANSLUCENCY_EXTRA_KEY,
  TSR_TRANSLUCENCY_PIXEL_ANIM_EXTRA_KEY,
  type TsrResurrectionSlot,
  type TsrResurrectionSlotInspection,
  type TsrStagedResurrectionTextures,
  type TsrTranslucencyInspection,
  type TsrTranslucencyValidRect,
} from './tsr-resurrection-ring.js';
import {
  type TsrThinGeometryConfigOptions,
  TsrThinGeometryController,
  type TsrThinGeometryInspection,
  type TsrThinGeometryShadingRange,
} from './tsr-thin-geometry.js';

export {
  computeTsrPrevAtomicBufferBytes,
  computeTsrPrevAtomicBufferWords,
  computeTsrReprojectionFieldBytes,
  evaluateTsrAtomicOcclusionCapability,
  type TsrAtomicOcclusionCapabilityInput,
  type TsrAtomicOcclusionCapabilityResult,
  type TsrAtomicOcclusionInspection,
} from './tsr-atomic-buffers.js';
export {
  computeTsrHistoryBudget,
  type DecodedTsrDiagnosticAtlas,
  type DecodedTsrDiagnosticPixel,
  decodeTsrDiagnosticAtlas,
  type ResolvedTsrHistoryColorFormat,
  resolveEffectiveTsrHistoryColorFormat,
  type TsrDiagnosticAttributedValue,
  type TsrDiagnosticCaptureConfig,
  type TsrDiagnosticCaptureStatus,
  type TsrDiagnosticFieldSource,
  type TsrDiagnosticFieldStatus,
  type TsrDiagnosticFrameTicket,
  type TsrDiagnosticRegion,
  type TsrHistoryBudgetInspection,
  type TsrHistoryColorFormatPolicy,
  type TsrResidentTextureLifecycleInspection,
} from './tsr-feature-diagnostics.js';
export {
  clampTsrMaxHistorySamples,
  computeTsrHistoryUpdateQuota,
  computeTsrTheoricRejectionBlend,
  packTsrSecondaryAndQualityWord,
  resolveEffectiveSpatialAaQuality,
  resolveTsrEffectiveHistoryScale,
  resolveTsrPresetDefaults,
  spatialAaQualityToIterations,
  type TsrComputedHistoryUpdateQuota,
  type TsrEffectiveHistoryScaleResolution,
  type TsrHistoryScaleDowngradeReason,
  type TsrHistoryUpdateQuality,
  type TsrQualityPreset,
  type TsrRejectionAntiAliasingQuality,
  unpackTsrSecondaryAndQualityWord,
} from './tsr-history-quota.js';
export {
  computeTsrRollingIndexCount,
  normalizeTsrResurrectionPeriod,
  selectTsrResurrectionRollingFrame,
  TSR_SEPARATE_OPAQUE_COLOR_EXTRA_KEY,
  TSR_SEPARATE_TRANSLUCENCY_EXTRA_KEY,
  TSR_TRANSLUCENCY_PIXEL_ANIM_EXTRA_KEY,
  type TsrResurrectionRollingSelection,
  type TsrResurrectionSlotInspection,
  type TsrTranslucencyInspection,
  type TsrTranslucencyValidRect,
} from './tsr-resurrection-ring.js';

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

export {
  applyTsrJitterToCamera,
  computeTsrJitter,
  createTsrCameraJitterScratch,
  type TsrCameraJitterScratch,
  temporalMaterialTextureMipBias,
  tsrHalton,
  tsrJitterSampleCount,
} from './tsr-jitter-math.js';

const TSR_PARAMS_BYTES = 336;
const TSR_RESURRECTION_INTERVAL = 31;
const TAA_FLICKER_PERIOD = 2;
const TAA_FLICKER_FRAME_RATE_CAP = 60;
const TAA_FLICKER_MAX_PARALLAX_VELOCITY = 10;
const TAA_FLICKER_MIN_BLEND = 0.05;
const STORAGE_HISTORY_USAGE = 0x01 | 0x02 | 0x04 | 0x08 | 0x10;
const RASTER_HISTORY_USAGE = 0x01 | 0x02 | 0x04 | 0x10;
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
  const manualExp =
    camera.tonemap === 'none'
      ? (camera.exposure ?? camera.preExposureHint ?? exposureHint)
      : (camera.exposure ?? exposureHint);
  const fallbackExp = isAuto ? (camera.autoExposure?.fallback ?? manualExp) : manualExp;
  return {
    useEyeAdapt: isAuto && hasAutoExposureCandidate,
    fallbackExp: Math.max(0.001, fallbackExp),
  };
}

function resolveFramePreExposure(frame: KernelStandardPipelineFrame): number {
  if (
    frame.preExposure !== undefined &&
    Number.isFinite(frame.preExposure) &&
    frame.preExposure > 0
  ) {
    return frame.preExposure;
  }
  if (
    frame.oneOverPreExposure !== undefined &&
    Number.isFinite(frame.oneOverPreExposure) &&
    frame.oneOverPreExposure > 0
  ) {
    return 1.0 / frame.oneOverPreExposure;
  }
  return 1.0;
}

function resolveFrameOneOverPreExposure(frame: KernelStandardPipelineFrame): number {
  if (
    frame.oneOverPreExposure !== undefined &&
    Number.isFinite(frame.oneOverPreExposure) &&
    frame.oneOverPreExposure > 0
  ) {
    return frame.oneOverPreExposure;
  }
  return 1.0 / resolveFramePreExposure(frame);
}

export { resolveRenderScaledExtent };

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

type ResurrectionSlot = TsrResurrectionSlot;

export interface TsrResurrectionInspection {
  readonly enabled: boolean;
  /** Snapshots that currently hold a frame. */
  readonly snapshots: number;
  /** Bytes held by the snapshot textures. */
  readonly bytes: number;
  readonly captures: number;
  readonly resurrectionFrame: number;
  readonly accumulatedFrameCount: number;
  readonly lastFrameRollingIndex: number;
  readonly rollingIndexCount: number;
  /** Source slot actually bound by the most recently committed frame (`null` if none). */
  readonly lastUsedSourceSlot: 0 | 1 | null;
  /** `storedAt` frame index of `lastUsedSourceSlot` on the most recently committed frame (`null` if none). */
  readonly lastUsedSourceStoredAt: number | null;
  /** Slot written on the most recently committed frame (`null` if that frame did not store a snapshot). */
  readonly lastCommittedStoreSlot: 0 | 1 | null;
  /** Next resurrection source slot selectable for an upcoming frame (`null` if none). */
  readonly activeSourceSlot: 0 | 1 | null;
  /** `storedAt` frame index of `activeSourceSlot` for an upcoming frame (`null` if none). */
  readonly nextSourceStoredAt: number | null;
  /** Persistent slot that the next persistent store will target. */
  readonly nextStoreSlot: 0 | 1;
  readonly slots: readonly [TsrResurrectionSlotInspection, TsrResurrectionSlotInspection];
}

export interface TsrKernelFeatureOptions extends TsrThinGeometryConfigOptions {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  readonly hdrFormat?: GPUTextureFormat | undefined;
  /** When true, history color preserves scene alpha and requires `rgba16float`. */
  readonly supportsAlpha?: boolean | undefined;
  /** Raster fallback capability gate: device supports rendering to `rg11b10ufloat` targets. */
  readonly rg11b10ufloatRenderable?: boolean | undefined;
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
  /** Detect periodic luma variation before rejecting shading history. */
  readonly flickering?: boolean | undefined;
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
  /** Compute atomic-buffer capability gate: max storage buffers per shader stage (requires `>= 2`). */
  readonly maxStorageBuffersPerShaderStage?: number | undefined;
  /** Compute atomic-buffer capability gate: max single storage-buffer binding byte size. */
  readonly maxStorageBufferBindingSize?: number | undefined;
  /** Compute atomic-buffer capability gate: max total GPU buffer byte size. */
  readonly maxBufferSize?: number | undefined;
  /** Enables local 2x2 velocity Jacobian & subpixel dilation boundary offset (default `true`). */
  readonly reprojectionField?: boolean | undefined;
  /** Enables compute thin-geometry ridge relaxation (default `false`; disabled on raster/reduced Web platforms). */
  readonly thinGeometryDetection?: boolean | undefined;
  /** Enables pixel-animation clamping & 3x3 filtered translucent rejection share (default `true`). */
  readonly pixelAnimationClamping?: boolean | undefined;
  /** Output-domain history resolution multiplier (`1` = 100% default, `2` = 200% / 4x pixels with `tsr-resolve`). */
  readonly historyScale?: 1 | 2 | undefined;
  /** Optional scalability preset setting default historyScale, updateQuality, and spatial AA iterations. */
  readonly qualityPreset?: TsrQualityPreset | undefined;
  /** History update kernel quality (`'low'`/`'medium'` = 5-tap PLUS; `'high'`/`'epic'` = PLUS_MOVE_FAR). */
  readonly historyUpdateQuality?: TsrHistoryUpdateQuality | undefined;
  /** Spatial anti-aliasing quality (`0` = off, `1` = 3 iterations, `2` = 8 iterations). */
  readonly rejectionAntiAliasingQuality?: TsrRejectionAntiAliasingQuality | undefined;
  /** Device max 2D texture dimension limit checked prior to allocating 2x history textures. */
  readonly maxTextureDimension2D?: number | undefined;
  /** Optional persistent history byte budget ceiling checked prior to allocating 2x history textures. */
  readonly maxHistoryPersistentBytes?: number | undefined;
  /** Optional single resource byte ceiling checked prior to allocating 2x history textures. */
  readonly maxSingleResourceBytes?: number | undefined;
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
  /** A camera preset overrides the host until a camera requests inheritance. */
  setCameraQuality(preset: TsrQualityPreset | undefined): void;
  getFlickering(): boolean;
  setReprojectionField(enabled: boolean): void;
  getReprojectionField(): boolean;
  setThinGeometryDetection(enabled: boolean): void;
  getThinGeometryDetection(): boolean;
  setThinGeometryShadingRange(range: TsrThinGeometryShadingRange): boolean;
  getThinGeometryShadingRange(): TsrThinGeometryShadingRange;
  setThinGeometryMinKeepLineContrast(value: number): boolean;
  setThinGeometryTranslucencyRejectionThreshold(value: number): boolean;
  inspectThinGeometry(): TsrThinGeometryInspection;
  setPixelAnimationClamping(enabled: boolean): void;
  getPixelAnimationClamping(): boolean;
  setHistoryScale(scale: 1 | 2): boolean;
  getHistoryScale(): 1 | 2;
  getEffectiveHistoryScale(): 1 | 2;
  getEffectiveHistoryRatio(): number;
  getHistoryScaleDowngradeReason(): TsrHistoryScaleDowngradeReason;
  setHistoryUpdateQuality(quality: TsrHistoryUpdateQuality): boolean;
  getHistoryUpdateQuality(): TsrHistoryUpdateQuality;
  setRejectionAntiAliasingQuality(quality: TsrRejectionAntiAliasingQuality): boolean;
  getRejectionAntiAliasingQuality(): TsrRejectionAntiAliasingQuality;
  getEffectiveSpatialAaIterations(): 0 | 3 | 8;
  inspectHistoryBudget(
    outputWidth?: number,
    outputHeight?: number,
    renderScaleOverride?: number,
  ): TsrHistoryBudgetInspection;
  armDiagnosticCapture(config: TsrDiagnosticCaptureConfig): boolean;
  clearDiagnosticCapture(): boolean;
  recycleDiagnosticCapture(): number;
  getDiagnosticCaptureStatus(): TsrDiagnosticCaptureStatus;
  setTranslucencyValidRect(rect: TsrTranslucencyValidRect | undefined): void;
  inspectTranslucency(): TsrTranslucencyInspection;
  inspectResurrection(viewKey?: string): TsrResurrectionInspection;
  inspectAtomicOcclusion(): TsrAtomicOcclusionInspection;
  getHistoryPool(): TemporalHistoryPool;
  commitPendingFrames(epochs?: Iterable<number>): void;
  discardPendingFrames(epochs?: Iterable<number>): void;
  getLastResetReason(): TemporalViewResetReason | undefined;
  /** Counts currently allocated persistent TSR history & resurrection textures across views. */
  getResidentHistoryTextureCount(): number;
  /** Inspects real committed vs pre-submit staged textures, atomics, resurrection, and effective format/path. */
  inspectResidentTextureLifecycle(): TsrResidentTextureLifecycleInspection;
  /** Counts resident per-view uniform/exposure buffers, transient atomics, and fallback/dummy auxiliary resources. */
  getResidentAuxiliaryResourceCount(): number;
  /** UE 5.9.0 `PrevViewInfo.TemporalAAHistory.RT[0]`: returns the previous committed unjittered
   * linear-HDR TSR history texture when valid for `frame`, or `undefined` when unavailable/reset. */
  getPrevSceneColorTexture(frame: KernelStandardPipelineFrame): TextureId | undefined;
  /** Releases all persistent TSR history, resurrection, and diagnostic textures while keeping shaders ready for re-enable. */
  releaseHistory(viewKey?: string): number;
  resetHistory(): void;
  dispose(): void;
}

function registerTsrShaders(
  assets: KernelOwnedAssetApi,
  name: string,
  useCompute: boolean,
  allowComputeStorageBuffers: boolean,
  hdrFormat: GPUTextureFormat,
): Result<
  {
    readonly opaque: ShaderProgramId;
    readonly clearPrev: ShaderProgramId;
    readonly dilate: ShaderProgramId;
    readonly dilateNoAtomics: ShaderProgramId;
    readonly analyze: ShaderProgramId;
    readonly analyzeNoAtomics: ShaderProgramId;
    readonly composeTranslucency: ShaderProgramId;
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
    readonly rejectNoAtomics: ShaderProgramId;
    readonly spatial: ShaderProgramId;
    readonly reconstruct: ShaderProgramId;
    readonly reconstructNoAtomics: ShaderProgramId;
    readonly reconstructHalf: ShaderProgramId;
    readonly reconstructHalfNoAtomics: ShaderProgramId;
    readonly reconstructFull: ShaderProgramId;
    readonly reconstructFullNoAtomics: ShaderProgramId;
    readonly reconstructFullHalf: ShaderProgramId;
    readonly reconstructFullHalfNoAtomics: ShaderProgramId;
    readonly all: readonly ShaderProgramId[];
  },
  KernelError
> {
  const baseComputeSpecs = [
    ['opaque', TSR_OPAQUE_WGSL, 'tsr_measure_opaque'],
    ['dilateNoAtomics', TSR_DILATE_NO_ATOMICS_VELOCITY_WGSL, 'tsr_dilate'],
    ['analyzeNoAtomics', TSR_ANALYZE_NO_ATOMICS_WGSL, 'tsr_analyze'],
    ['composeTranslucency', TSR_COMPOSE_TRANSLUCENCY_WGSL, 'tsr_compose_translucency'],
    ['resurrectGuide', TSR_RESURRECT_GUIDE_WGSL, 'tsr_resurrect_guide'],
    ['moireClamp', TSR_MOIRE_CLAMP_WGSL, 'tsr_moire_clamp'],
    ['moireMeasure', TSR_MOIRE_MEASURE_WGSL, 'tsr_moire_measure'],
    ['moireUpdate', TSR_MOIRE_UPDATE_WGSL, 'tsr_moire_update'],
    ['moireHistory', TSR_MOIRE_HISTORY_WGSL, 'tsr_moire_history'],
    ['clamp', TSR_CLAMP_WGSL, 'tsr_clamp'],
    ['measure', TSR_MEASURE_WGSL, 'tsr_measure'],
    ['resurrectClamp', TSR_RESURRECT_CLAMP_WGSL, 'tsr_clamp'],
    ['resurrectMeasure', TSR_RESURRECT_MEASURE_WGSL, 'tsr_resurrect_measure'],
    ['rejectNoAtomics', TSR_REJECT_NO_ATOMICS_WGSL, 'tsr_reject'],
    ['spatial', TSR_SPATIAL_WGSL, 'tsr_spatial'],
    ['reconstructNoAtomics', TSR_RECONSTRUCT_LEAN_NO_ATOMICS_WGSL, 'tsr_reconstruct'],
    ['reconstructHalfNoAtomics', TSR_RECONSTRUCT_LEAN_HALF_NO_ATOMICS_WGSL, 'tsr_reconstruct'],
    ['reconstructFullNoAtomics', TSR_RECONSTRUCT_NO_ATOMICS_WGSL, 'tsr_reconstruct'],
    ['reconstructFullHalfNoAtomics', TSR_RECONSTRUCT_HALF_NO_ATOMICS_WGSL, 'tsr_reconstruct'],
  ] as const;
  const storageComputeSpecs = [
    ['clearPrev', TSR_CLEAR_PREV_WGSL, 'tsr_clear_prev'],
    ['dilate', TSR_DILATE_VELOCITY_WGSL, 'tsr_dilate'],
    ['analyze', TSR_ANALYZE_WGSL, 'tsr_analyze'],
    ['reject', TSR_REJECT_WGSL, 'tsr_reject'],
    ['reconstruct', TSR_RECONSTRUCT_LEAN_WGSL, 'tsr_reconstruct'],
    ['reconstructHalf', TSR_RECONSTRUCT_LEAN_HALF_WGSL, 'tsr_reconstruct'],
    ['reconstructFull', TSR_RECONSTRUCT_WGSL, 'tsr_reconstruct'],
    ['reconstructFullHalf', TSR_RECONSTRUCT_HALF_WGSL, 'tsr_reconstruct'],
  ] as const;
  const computeSpecs = allowComputeStorageBuffers
    ? [...baseComputeSpecs, ...storageComputeSpecs]
    : [...baseComputeSpecs];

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
      'composeTranslucency',
      TSR_COMPOSE_TRANSLUCENCY_FRAGMENT_WGSL,
      'tsr_compose_translucency_fragment',
      ['rgba16float', 'rgba16float'],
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
  if (useCompute && !allowComputeStorageBuffers) {
    map.dilate = map.dilateNoAtomics ?? (0 as ShaderProgramId);
    map.analyze = map.analyzeNoAtomics ?? (0 as ShaderProgramId);
    map.reject = map.rejectNoAtomics ?? (0 as ShaderProgramId);
    map.reconstruct = map.reconstructNoAtomics ?? (0 as ShaderProgramId);
    map.reconstructHalf = map.reconstructHalfNoAtomics ?? (0 as ShaderProgramId);
    map.reconstructFull = map.reconstructFullNoAtomics ?? (0 as ShaderProgramId);
    map.reconstructFullHalf = map.reconstructFullHalfNoAtomics ?? (0 as ShaderProgramId);
  }
  const req = (k: string): ShaderProgramId => map[k] ?? (0 as ShaderProgramId);
  return ok({
    opaque: req('opaque'),
    clearPrev: req('clearPrev'),
    dilate: req('dilate'),
    dilateNoAtomics: req('dilateNoAtomics'),
    analyze: req('analyze'),
    analyzeNoAtomics: req('analyzeNoAtomics'),
    composeTranslucency: req('composeTranslucency'),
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
    rejectNoAtomics: req('rejectNoAtomics'),
    spatial: req('spatial'),
    reconstruct: req('reconstruct'),
    reconstructNoAtomics: req('reconstructNoAtomics'),
    reconstructHalf: req('reconstructHalf'),
    reconstructHalfNoAtomics: req('reconstructHalfNoAtomics'),
    reconstructFull: req('reconstructFull'),
    reconstructFullNoAtomics: req('reconstructFullNoAtomics'),
    reconstructFullHalf: req('reconstructFullHalf'),
    reconstructFullHalfNoAtomics: req('reconstructFullHalfNoAtomics'),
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
    readonly skipTemporal: boolean;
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
        return !st.skipTemporal && (st.useEyeAdapt || st.hadGpuExposure);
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

function packTsrPreExposureCore(
  paramsF32: Float32Array,
  frame: KernelStandardPipelineFrame,
  vs: TsrFrameParamsViewState,
  historyValid: boolean,
): void {
  const currPreExp = resolveFramePreExposure(frame);
  const oneOverCurrPreExp = resolveFrameOneOverPreExposure(frame);
  const prevPreExp = historyValid && vs.prevPreExposure > 0 ? vs.prevPreExposure : currPreExp;
  paramsF32[80] = oneOverCurrPreExp;
  paramsF32[81] = currPreExp / prevPreExp;
  paramsF32[82] = 1.0;
  paramsF32[83] = 0.0;
}

function resolveTsrResurrectionPreExpCorr(
  frame: KernelStandardPipelineFrame,
  slotPreExposure: number,
): number {
  return slotPreExposure > 0 ? resolveFramePreExposure(frame) / slotPreExposure : 1.0;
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
  flickering: boolean,
  hasTransparent = false,
  secondaryQualityWord?: number,
): void {
  const { paramsBytes, paramsF32, paramsU32 } = ctx;
  const cam = frame.camera;
  const jxUv = cam.jitterNdc !== undefined ? cam.jitterNdc[0] * 0.5 : 0;
  const jyUv = cam.jitterNdc !== undefined ? -cam.jitterNdc[1] * 0.5 : 0;
  const analysisValid = historyValid && vs.prevInputW > 0 && vs.prevInputH > 0;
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
  paramsU32[11] =
    secondaryQualityWord !== undefined ? secondaryQualityWord >>> 0 : hasSecondary ? 1 : 0;
  paramsU32[12] = hasCoverage ? 1 : 0;
  paramsF32[13] = deltaSeconds;
  paramsF32[14] = frameOutW;
  paramsF32[15] = frameOutH;

  const flicker = computeFlickerTerms(deltaSeconds, frameInW);
  paramsF32[20] = flickering ? flicker.invThreshold : 0;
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
    paramsF32[82] = resolveTsrResurrectionPreExpCorr(frame, slot.preExposure);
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
  ensure(emitHalf?: boolean): Result<ShaderProgramId, KernelError>;
  dispose(): void;
} {
  let resolveShader: ShaderProgramId | undefined;
  let resolveHalfShader: ShaderProgramId | undefined;
  return {
    ensure(emitHalf = false): Result<ShaderProgramId, KernelError> {
      if (useCompute && emitHalf) {
        if (resolveHalfShader !== undefined) return ok(resolveHalfShader);
        const resHalf = assets.registerShaderProgram({
          code: TSR_RESOLVE_HALF_WGSL,
          computeEntryPoint: 'tsr_resolve',
          layoutFamilyId: 0,
          bindGroupLayouts: [deriveGroup0LayoutFromWgsl(TSR_RESOLVE_HALF_WGSL)],
          label: `${name}.resolveHalf`,
        });
        if (resHalf.ok) resolveHalfShader = resHalf.value;
        return resHalf;
      }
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
      if (resolveHalfShader !== undefined) {
        assets.destroyShaderProgram(resolveHalfShader);
        resolveHalfShader = undefined;
      }
    },
  };
}

export const TSR_FEATURE_FLAG_INPUT_DILATED_PREV = 1;
export const TSR_FEATURE_FLAG_REPROJECTION_FIELD = 2;
export const TSR_FEATURE_FLAG_THIN_GEOMETRY = 4;
export const TSR_FEATURE_FLAG_PIXEL_ANIMATION_CLAMP = 8;

/**
 * Explicit producer/consumer boundary for the three independent spatial/temporal
 * coverage and occlusion streams around TSR:
 * 1. `sceneDepthCoverage`: optional output-domain opaque temporal witness (`sceneCoverage`),
 *    emitted by `kernel.scene-velocity` for dynamic-resolution TAAU and disabled by standard
 *    host TSR (`!tsrFeatureActive && drsEnabled`).
 * 2. `previousClosestOccluder`: previous-frame input-domain closest-depth + hole-filling
 *    velocity competition written by velocity dilation and consumed by history decimation.
 * 3. `thinGeometryMaterialCoverage`: input/history-domain material-class coverage produced
 *    only when compute thin-geometry detection is active, consumed by thin-geometry detection,
 *    translucency relaxation, and shading rejection clamp-box interpolation.
 */
// Note: `tsr-prev-atomics` uses the current `InputExtent` 8x8 two-slice grid, whereas
// `previousGuide` and `previousMoire` clamp sampling to `[0, previousInputSize)`.

export function buildTsrFeatureFlagsMask(
  leanTemporal: boolean,
  reprojectionFieldEnabled: boolean,
  useCompute: boolean,
  thinGeometryEnabled: boolean,
  pixelAnimationClampEnabled: boolean,
): number {
  let mask = 0;
  if (leanTemporal) mask |= TSR_FEATURE_FLAG_INPUT_DILATED_PREV;
  if (reprojectionFieldEnabled) mask |= TSR_FEATURE_FLAG_REPROJECTION_FIELD;
  if (useCompute && thinGeometryEnabled) mask |= TSR_FEATURE_FLAG_THIN_GEOMETRY;
  if (pixelAnimationClampEnabled) mask |= TSR_FEATURE_FLAG_PIXEL_ANIMATION_CLAMP;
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
  dilatedSlot: TemporalHistorySlot | undefined,
  hasPrevVp: boolean,
): boolean {
  if (stripHistory || resetReason !== undefined || !hasPrevVp) return false;
  return colorSlot?.historyValid === true && dilatedSlot?.historyValid === true;
}

function resolveViewPoolScopeKey(viewKey: string): string {
  return viewKey.length > 0 ? viewKey : 'default';
}

export function createTsrKernelFeature(
  assets: KernelOwnedAssetApi,
  options: TsrKernelFeatureOptions = {},
): Result<TsrKernelFeatureHandle, KernelError> {
  const useCompute = options.supportsCompute !== false;
  const initCfg = resolveTsrInitialRuntimeConfig(options, useCompute, TSR_RESURRECTION_INTERVAL);
  const { name, stage, hdrFormat, resolvedColorFormat, resurrectionInterval } = initCfg;
  if (!useCompute) {
    const rasterCheck = checkTsrRasterSupport(options, hdrFormat);
    if (!rasterCheck.ok) return rasterCheck;
  }
  const historyUsage = useCompute ? STORAGE_HISTORY_USAGE : RASTER_HISTORY_USAGE;
  const ownsPool = options.historyPool === undefined;
  const historyPool = options.historyPool ?? new TemporalHistoryPool(assets);
  const allowComputeStorageBuffers =
    useCompute && (options.maxStorageBuffersPerShaderStage ?? 8) >= 2;

  const shadersRes = registerTsrShaders(
    assets,
    name,
    useCompute,
    allowComputeStorageBuffers,
    hdrFormat,
  );
  if (!shadersRes.ok) {
    if (ownsPool) historyPool.dispose();
    return shadersRes;
  }
  const shaders = shadersRes.value;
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
  const atomicBuffersController = new TsrTransientAtomicBuffersController(
    assets,
    name,
    useCompute,
    {
      maxStorageBuffersPerShaderStage: options.maxStorageBuffersPerShaderStage,
      maxStorageBufferBindingSize: options.maxStorageBufferBindingSize,
      maxBufferSize: options.maxBufferSize,
    },
  );
  const thinGeometryController = new TsrThinGeometryController(
    assets,
    name,
    useCompute,
    Boolean(options.thinGeometryDetection),
    options,
  );

  let sceneVelocityProvider = options.sceneVelocityProvider;
  let eyeAdaptationSource = options.eyeAdaptationSource;
  let emitHalfOutput = Boolean(options.emitHalfOutput);
  let renderScale = initCfg.renderScale;
  let exposureHint = initCfg.exposureHint;
  let cameraPreset: TsrQualityPreset | undefined;
  let hostQuality = initCfg;
  let resurrection = initCfg.resurrection;
  let flickering = initCfg.flickering;
  let reprojectionFieldEnabled = initCfg.reprojectionField;
  let thinGeometryEnabled = initCfg.thinGeometry;
  let pixelAnimationClampEnabled = initCfg.pixelAnimationClamp;
  let historyScale: 1 | 2 = initCfg.historyScale;
  const configuredHistorySamples = initCfg.historySamples;
  const maxTextureDimension2D = options.maxTextureDimension2D;
  const maxHistoryPersistentBytes = options.maxHistoryPersistentBytes;
  const maxSingleResourceBytes = options.maxSingleResourceBytes;
  let historyUpdateQuality: TsrHistoryUpdateQuality = initCfg.historyUpdateQuality;
  let rejectionAntiAliasingQuality: TsrRejectionAntiAliasingQuality =
    initCfg.rejectionAntiAliasingQuality;
  let lastEffectiveHistoryScale: 1 | 2 = initCfg.historyScale;
  let hasMeasuredOutputSize = false;
  let lastOutW = 128;
  let lastOutH = 128;
  let lastCommittedRenderScale = initCfg.renderScale;
  let lastFixedSceneScale = false;
  let lastPersistentBytes = 0;
  let lastLeanTemporal = useCompute;
  let lastHasTranslucentResponse = false;
  let resurrectionCaptures = 0;
  let activeViewKey = '';
  let lastResetReason: TemporalViewResetReason | undefined;
  let translucencyValidRect: TsrTranslucencyValidRect | undefined;
  let lastTranslucencyInspection: TsrTranslucencyInspection = {
    hasSeparateTranslucency: false,
    hasSeparateOpaqueScene: false,
    hasTranslucencyPixelAnimation: false,
    hasInPlaceTransparentComposite: false,
    capabilityStatus: 'opaque-only',
    validRect: [0, 0, 128, 128],
  };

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
    readonly coverageKey: string;
    readonly scopeViewKey: string;
    readonly labelSuffix: string;
    readonly resurrectionSlots: [ResurrectionSlot, ResurrectionSlot];
    readonly temporalHistory: TemporalViewHistorySnapshot;
    resurrectionFrame: number;
    accumulatedFrameCount: number;
    lastFrameRollingIndex: number;
    lastUsedSourceSlot: 0 | 1 | null;
    lastUsedSourceStoredAt: number | null;
    lastCommittedStoreSlot: 0 | 1 | null;
    pendingFrameCommit: PendingTsrFrameCommit | undefined;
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
    tsrFrameIndex: number;
    hasCommittedFrame: boolean;
    committedOutW: number;
    committedOutH: number;
    committedRenderScale: number;
    committedFixedSceneScale: boolean;
    committedHistoryScale: 1 | 2;
    committedHistoryRatio: number;
    committedDowngradeReason: TsrHistoryScaleDowngradeReason;
    committedPersistentBytes: number;
    committedHasTranslucentResponse: boolean;
    hasCommittedCoverage: boolean;
    prevThinUseLine: boolean;
    prevThinUseTrans: boolean;
    opaqueParamsBuf: BufferId | undefined;
    tsrParamsBuf: BufferId | undefined;
    exposureHistoryBuf: BufferId | undefined;
  }

  let ownedPoolManagedExternally = false;
  const pendingOwnedAutoEpochs = new Set<number>();
  const viewStates = new Map<string, TsrViewState>();
  const commitHookKey = `${name}.commit-hook`;
  historyPool.registerCommitHook(commitHookKey, (ctx) => {
    for (const e of ctx.epochs) pendingOwnedAutoEpochs.delete(e);
    if (ctx.unscoped) pendingOwnedAutoEpochs.clear();
    for (const vs of viewStates.values()) {
      resurrectionCaptures += commitPendingTsrViewState(assets, vs, ctx, (commit) => {
        // Retire optional state only for this view and only after successful submission.
        if (!commit.flickering && historyPool.peek(vs.moireKey, vs.scopeViewKey)) {
          historyPool.release(vs.moireKey, vs.scopeViewKey);
        }
        if (
          !commit.resurrection &&
          vs.resurrectionSlots.some((slot) => slot.colorTex !== undefined)
        ) {
          destroyTsrResurrectionSlot(assets, vs.resurrectionSlots[0]);
          destroyTsrResurrectionSlot(assets, vs.resurrectionSlots[1]);
          vs.lastCommittedStoreSlot = null;
        }
        hasMeasuredOutputSize = true;
        lastOutW = commit.outW;
        lastOutH = commit.outH;
        lastCommittedRenderScale = commit.renderScale;
        lastFixedSceneScale = commit.fixedSceneScale;
        lastEffectiveHistoryScale = commit.effectiveHistoryScale;
        lastPersistentBytes = commit.persistentBytes;
        lastLeanTemporal = commit.leanTemporal;
        lastHasTranslucentResponse = commit.hasTranslucentResponse;
        lastResetReason = commit.resetReason;
      });
    }
  });
  historyPool.registerDiscardHook(commitHookKey, (ctx) => {
    for (const e of ctx.epochs) pendingOwnedAutoEpochs.delete(e);
    if (ctx.unscoped) pendingOwnedAutoEpochs.clear();
    for (const vs of viewStates.values()) {
      discardPendingTsrViewState(assets, vs, ctx);
    }
  });

  const getViewState = (viewKey: string): TsrViewState => {
    let st = viewStates.get(viewKey);
    if (st !== undefined) return st;
    const suffix = viewKey.length > 0 && viewKey !== 'default' ? `${viewKey}-` : '';
    const keyPrefix = viewKey.length > 0 ? `${name}.${viewKey}` : name;
    st = {
      viewKey,
      scopeViewKey: resolveViewPoolScopeKey(viewKey),
      colorKey: `${keyPrefix}.color-history`,
      stabKey: `${keyPrefix}.stab-history`,
      dilatedKey: `${keyPrefix}.dilated-history`,
      guideKey: `${keyPrefix}.guide-history`,
      moireKey: `${keyPrefix}.moire-history`,
      coverageKey: `${keyPrefix}.coverage-history`,
      labelSuffix: suffix,
      resurrectionSlots: [createTsrResurrectionSlot(), createTsrResurrectionSlot()],
      temporalHistory: createTemporalViewHistorySnapshot(),
      resurrectionFrame: 0,
      accumulatedFrameCount: 0,
      lastFrameRollingIndex: 0,
      lastUsedSourceSlot: null,
      lastUsedSourceStoredAt: null,
      lastCommittedStoreSlot: null,
      pendingFrameCommit: undefined,
      prevUnjitteredVp: new Float32Array(16),
      prevCamPos: [0, 0, 0],
      prevJitterUv: [0, 0],
      hasPrevVp: false,
      prevLeanTemporal: undefined,
      prevInputW: 0,
      prevInputH: 0,
      prevGuideExposure: 1,
      prevPreExposure: 1,
      hadGpuExposure: false,
      tsrFrameIndex: 0,
      hasCommittedFrame: false,
      committedOutW: lastOutW,
      committedOutH: lastOutH,
      committedRenderScale: renderScale,
      committedFixedSceneScale: false,
      committedHistoryScale: historyScale,
      committedHistoryRatio: historyScale,
      committedDowngradeReason: 'none',
      committedPersistentBytes: 0,
      committedHasTranslucentResponse: false,
      hasCommittedCoverage: false,
      prevThinUseLine: thinGeometryController.usesIntensityLineBit(),
      prevThinUseTrans: thinGeometryController.usesTranslucencyBit(),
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
  const countViewHistoryTextures = (vs: TsrViewState): number => {
    let n = 0;
    for (const k of [
      vs.colorKey,
      vs.stabKey,
      vs.dilatedKey,
      vs.guideKey,
      vs.moireKey,
      vs.coverageKey,
    ]) {
      if (historyPool.peek(k, vs.scopeViewKey) !== undefined) n += 2;
    }
    for (const slot of vs.resurrectionSlots) {
      if (slot.guideTex !== undefined) n += 1;
      if (slot.colorTex !== undefined) n += 1;
      if (slot.metadataTex !== undefined) n += 1;
    }
    return n;
  };

  const destroyViewGpuBuffers = (vs: TsrViewState): void => {
    if (vs.opaqueParamsBuf !== undefined) assets.destroyBuffer(vs.opaqueParamsBuf);
    if (vs.tsrParamsBuf !== undefined) assets.destroyBuffer(vs.tsrParamsBuf);
    if (vs.exposureHistoryBuf !== undefined) assets.destroyBuffer(vs.exposureHistoryBuf);
    vs.opaqueParamsBuf = undefined;
    vs.tsrParamsBuf = undefined;
    vs.exposureHistoryBuf = undefined;
    thinGeometryController.releaseAuxiliaryResources(vs.viewKey);
  };

  const releaseViewHistoryTextures = (vs: TsrViewState): number => {
    const before = countViewHistoryTextures(vs);
    for (const k of [
      vs.colorKey,
      vs.stabKey,
      vs.dilatedKey,
      vs.guideKey,
      vs.moireKey,
      vs.coverageKey,
    ]) {
      historyPool.release(k, vs.scopeViewKey);
    }
    discardPendingTsrViewState(assets, vs);
    destroyTsrResurrectionSlot(assets, vs.resurrectionSlots[0]);
    destroyTsrResurrectionSlot(assets, vs.resurrectionSlots[1]);
    destroyViewGpuBuffers(vs);
    vs.resurrectionFrame = 0;
    vs.accumulatedFrameCount = 0;
    vs.lastFrameRollingIndex = 0;
    vs.lastUsedSourceSlot = null;
    vs.lastUsedSourceStoredAt = null;
    vs.lastCommittedStoreSlot = null;
    vs.temporalHistory.hasSubmitted = false;
    vs.hasPrevVp = false;
    vs.hasCommittedFrame = false;
    vs.hasCommittedCoverage = false;
    vs.hadGpuExposure = false;
    return before;
  };

  const ensureResurrectionSlot = (
    vs: TsrViewState,
    slotIndex: 0 | 1,
    width: number,
    height: number,
    guideWidth: number,
    guideHeight: number,
    preserveCommittedOnMismatch = false,
  ): TsrStagedResurrectionTextures | undefined =>
    ensureTsrResurrectionSlotTextures(
      assets,
      vs.labelSuffix,
      hdrFormat,
      vs.resurrectionSlots[slotIndex],
      slotIndex,
      width,
      height,
      guideWidth,
      guideHeight,
      preserveCommittedOnMismatch,
    );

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
      const effScale = frame.renderScale ?? renderScale;
      const inExt = resolveRenderScaledExtent(outW, outH, effScale, frame.fixedSceneScale);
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
      opaqueF32[1] = resolveFrameOneOverPreExposure(frame);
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
      if (targets.sceneDepth === undefined || (!flickering && !thinGeometryController.isActive()))
        return ok(undefined);
      const srcColor = targets.currentColor ?? targets.sceneColor;
      const opaqueGuideRes = builder.createTexture('tsr-opaque-guide', {
        format: 'rgba8unorm',
        ...tsrInputSize(targets),
      });
      if (!opaqueGuideRes.ok) return opaqueGuideRes;
      const opaqueGuide = opaqueGuideRes.value;
      targets.setExtra?.(TSR_OPAQUE_GUIDE_EXTRA_SLOT, opaqueGuide);
      return installOpaqueMeasurePasses(builder, targets, srcColor, opaqueGuide, `${name}.opaque`);
    },
  };

  const resolveInstallTargetInputs = (
    targets: Parameters<KernelRenderFeature<KernelStandardPipelineFrame>['install']>[1],
  ) => {
    const srcColor = targets.currentColor ?? targets.sceneColor;
    const depthSource =
      targets.resolvedDepth ??
      targets.extras?.resolvedDepth ??
      targets.extras?.gbufDepth ??
      targets.sceneDepth;
    const extras = targets.extras;
    const sceneVelHandle = extras?.[SCENE_VELOCITY_EXTRA_KEY];
    const coverageHandle = extras?.[SCENE_COVERAGE_EXTRA_KEY];
    const secondaryHandle = resolveTsrSecondaryReactivity(targets);
    const separateTransHandle = extras?.[TSR_SEPARATE_TRANSLUCENCY_EXTRA_KEY];
    const separateOpaqueHandle = extras?.[TSR_SEPARATE_OPAQUE_COLOR_EXTRA_KEY];
    const transPixelAnimHandle = extras?.[TSR_TRANSLUCENCY_PIXEL_ANIM_EXTRA_KEY];
    const hasSeparateTranslucency = separateTransHandle !== undefined;
    const hasCoverage = coverageHandle !== undefined;
    const hasSecondary = secondaryHandle !== undefined;
    return {
      srcColor,
      depthSource,
      sceneVelHandle,
      coverageHandle,
      secondaryHandle,
      separateTransHandle,
      separateOpaqueHandle,
      transPixelAnimHandle,
      hasSeparateTranslucency,
      hasSeparateOpaqueScene: separateOpaqueHandle !== undefined,
      hasTranslucencyPixelAnim: transPixelAnimHandle !== undefined,
      hasCoverage,
      hasSecondary,
      leanTemporal: useCompute && !hasCoverage && !hasSecondary,
      hasTransparent: targets.hasTransparent === true,
      hasInPlaceTransparentResponse: targets.hasTransparent === true && !hasSeparateTranslucency,
    };
  };

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name,
    stage,
    after: ['kernel.gtao', 'kernel.ssgi'],
    before: ['kernel.auto-exposure.half', 'kernel.auto-exposure', 'kernel.camera-post-effects'],
    enabled: options.enabled ?? true,
    topologyKey(topo) {
      const outW = Math.max(1, (topo.surfaceWidth ?? lastOutW) | 0);
      const outH = Math.max(1, (topo.surfaceHeight ?? lastOutH) | 0);
      const effScale =
        topo.surfaceWidth !== undefined && topo.surfaceHeight !== undefined
          ? (topo.renderScale ?? 1.0)
          : renderScale;
      const inExt = resolveRenderScaledExtent(outW, outH, effScale, topo.fixedSceneScale);
      return buildTsrStructuralTopologyKey({
        outputWidth: outW,
        outputHeight: outH,
        inputWidth: inExt.width,
        inputHeight: inExt.height,
        hasTransparent: topo.hasTransparent === true,
        requestedHistoryScale: historyScale,
        useCompute,
        hdrBpp: hdrFormat === 'rg11b10ufloat' ? 4 : 8,
        resurrection,
        flickering: flickering || thinGeometryController.isActive(),
        spatialActive:
          resolveEffectiveSpatialAaQuality(historyUpdateQuality, rejectionAntiAliasingQuality) > 0,
        thinGeometryActive: thinGeometryController.isActive(),
        emitHalfOutput,
        maxTextureDimension2D,
        maxHistoryPersistentBytes,
        maxSingleResourceBytes,
      });
    },
    ...(ownsPool
      ? {
          onBeginSubmissionScope() {
            ownedPoolManagedExternally = true;
            return historyPool.beginTouchEpoch();
          },
          onCommitSubmissionScope(epochs: ReadonlySet<number>) {
            historyPool.advanceFrame({ epochs });
          },
          onDiscardSubmissionScope(epochs: ReadonlySet<number>) {
            historyPool.discardPendingFrame({ epochs });
          },
        }
      : {}),
    install(builder, targets) {
      if (targets.sceneDepth === undefined) return ok(undefined);
      const ti = resolveInstallTargetInputs(targets);
      const {
        srcColor,
        sceneVelHandle,
        coverageHandle,
        secondaryHandle,
        separateTransHandle,
        separateOpaqueHandle,
        transPixelAnimHandle,
        hasSeparateTranslucency,
        hasSeparateOpaqueScene,
        hasTranslucencyPixelAnim,
        hasCoverage,
        hasSecondary,
        leanTemporal,
        hasTransparent,
        hasInPlaceTransparentResponse,
      } = ti;
      const depthView = builder.view(ti.depthSource ?? targets.sceneDepth, {
        aspect: 'depth-only',
      });
      diagnosticController.markGraphRebuilt();
      if (!hasMeasuredOutputSize) {
        lastLeanTemporal = leanTemporal;
        lastHasTranslucentResponse = hasInPlaceTransparentResponse;
      }
      const hdrBpp = hdrFormat === 'rg11b10ufloat' ? 4 : 8;
      const graphThinGeometryActive = thinGeometryController.isActive();
      // Thin-geometry relaxation shares the moire stages even when the flicker period is zero.
      const graphMoireActive = flickering || graphThinGeometryActive;
      const graphSpatialActive =
        resolveEffectiveSpatialAaQuality(historyUpdateQuality, rejectionAntiAliasingQuality) > 0;
      const resolveInstalledHistoryPlan = (): Result<
        {
          readonly installedHistoryScale: 1 | 2;
          readonly resolveEmitsHalf: boolean;
          readonly resolveProgram: ShaderProgramId | undefined;
        },
        KernelError
      > => {
        const installOutExt =
          targets.surfaceExtent ??
          (hasMeasuredOutputSize ? { width: lastOutW, height: lastOutH } : undefined);
        const installInExt =
          targets.surfaceExtent !== undefined
            ? (targets.sceneExtent ?? targets.surfaceExtent)
            : installOutExt !== undefined
              ? resolveRenderScaledExtent(
                  installOutExt.width,
                  installOutExt.height,
                  lastCommittedRenderScale,
                  lastFixedSceneScale,
                )
              : undefined;
        const scaleVal: 1 | 2 =
          installOutExt !== undefined && installInExt !== undefined
            ? resolveTsrEffectiveHistoryScale({
                outputWidth: installOutExt.width,
                outputHeight: installOutExt.height,
                inputWidth: installInExt.width,
                inputHeight: installInExt.height,
                requestedHistoryScale: historyScale,
                hdrBpp,
                leanTemporal,
                hasTranslucentResponse: hasInPlaceTransparentResponse,
                resurrection,
                flickering: graphMoireActive,
                thinGeometryActive: graphThinGeometryActive,
                maxTextureDimension2D,
                maxHistoryPersistentBytes,
                maxSingleResourceBytes,
              }).effectiveHistoryScale
            : historyScale;
        const emitsHalf = emitHalfOutput && useCompute && scaleVal === 2;
        if (scaleVal !== 2) {
          return ok({
            installedHistoryScale: scaleVal,
            resolveEmitsHalf: emitsHalf,
            resolveProgram: undefined,
          });
        }
        const rsRes = resolveRegistrar.ensure(emitsHalf);
        if (!rsRes.ok) return rsRes;
        return ok({
          installedHistoryScale: scaleVal,
          resolveEmitsHalf: emitsHalf,
          resolveProgram: rsRes.value,
        });
      };
      const histPlanRes = resolveInstalledHistoryPlan();
      if (!histPlanRes.ok) return histPlanRes;
      const { installedHistoryScale, resolveEmitsHalf, resolveProgram } = histPlanRes.value;

      let colorSlot: TemporalHistorySlot | undefined;
      let stabSlot: TemporalHistorySlot | undefined;
      let dilatedSlot: TemporalHistorySlot | undefined;
      let guideSlot: TemporalHistorySlot | undefined;
      let moireSlot: TemporalHistorySlot | undefined;
      let coverageSlot: TemporalHistorySlot | undefined;

      // Per-frame cached values prepared once before `tsr-exposure-sync` / `tsr-dilate`
      let frameViewState: TsrViewState = getViewState(activeViewKey);
      let frameInW = 1;
      let frameInH = 1;
      let frameOutW = 1;
      let frameOutH = 1;
      let frameHistW = 1;
      let frameHistH = 1;
      let frameEffRenderScale = renderScale;
      let frameEffectiveHistoryScale: 1 | 2 = installedHistoryScale;
      let frameEffectiveHistoryRatio: number = installedHistoryScale;
      let frameDowngradeReason: TsrHistoryScaleDowngradeReason = 'none';
      let framePersistentBytes = 0;
      let frameResetReason: TemporalViewResetReason | undefined;
      let frameViewSlice: { readonly offset: number; readonly length: number } = {
        offset: 0,
        length: SCENE_VELOCITY_VIEW_BYTES,
      };
      let frameResSource: 0 | 1 | undefined;
      let frameResStoreDue = false;
      let frameResStoreSlot: 0 | 1 = 0;
      let frameRollingIndexCount = computeTsrRollingIndexCount(resurrectionInterval);
      let frameCurrentRollingIndex = 0;
      let frameStagedResTextures: TsrStagedResurrectionTextures | undefined;
      let frameTouchEpoch = 1;
      let frameSkipTemporal = false;
      let frameReset = true;
      let frameCurrExposure = 1;
      let frameUseEyeAdapt = false;
      let frameEvalInput: TemporalViewEvaluationInput | undefined;
      let framePreparedFor: KernelStandardPipelineFrame | undefined;
      let frameParamsBufPreparedFor: KernelStandardPipelineFrame | undefined;
      let frameViewPreparedFor: KernelStandardPipelineFrame | undefined;

      const beginFrameEpochAndCleanPendingView = (): TsrViewState => {
        if (ownsPool && !ownedPoolManagedExternally) {
          if (pendingOwnedAutoEpochs.size > 0) {
            historyPool.advanceFrame({ epochs: pendingOwnedAutoEpochs });
          }
          frameTouchEpoch = historyPool.beginTouchEpoch();
        } else {
          frameTouchEpoch = historyPool.currentTouchEpoch;
        }
        const vs = getViewState(activeViewKey);
        if (vs.pendingFrameCommit !== undefined) {
          destroyStagedResurrectionTextures(
            assets,
            vs.pendingFrameCommit.pendingResurrection?.stagedTextures,
          );
          vs.pendingFrameCommit = undefined;
        }
        return vs;
      };

      const prepareFrameResurrectionRing = (
        vs: TsrViewState,
        inW: number,
        inH: number,
        histW: number,
        histH: number,
      ): void => {
        const rollingSel = selectTsrResurrectionRollingFrame({
          enabled: resurrection,
          reset: frameReset,
          skipTemporal: frameSkipTemporal,
          interval: resurrectionInterval,
          accumulatedFrameCount: vs.accumulatedFrameCount,
          lastFrameRollingIndex: vs.lastFrameRollingIndex,
          slots: vs.resurrectionSlots,
          inW,
          inH,
          histW,
          histH,
        });
        frameRollingIndexCount = rollingSel.rollingIndexCount;
        frameCurrentRollingIndex = rollingSel.currentFrameRollingIndex;
        frameResSource = rollingSel.sourceSlot;
        frameResStoreDue = rollingSel.storeDue;
        frameResStoreSlot = rollingSel.storeSlot;
        frameStagedResTextures = undefined;
        if (!resurrection) return;
        for (const slotIdx of [0, 1] as const) {
          const isStoreTarget = frameResStoreDue && frameResStoreSlot === slotIdx;
          if (vs.resurrectionSlots[slotIdx].storedAt === undefined || isStoreTarget) {
            const staged = ensureResurrectionSlot(
              vs,
              slotIdx,
              histW,
              histH,
              inW,
              inH,
              isStoreTarget,
            );
            if (isStoreTarget && staged !== undefined) {
              frameStagedResTextures = staged;
            }
          }
        }
      };

      const acquireAnalysisSlot = (
        vs: TsrViewState,
        key: string,
        label: string,
        width: number,
        height: number,
      ): TemporalHistorySlot | undefined => {
        const acquired = historyPool.acquire(
          key,
          {
            width,
            height,
            format: TEXTURE_FORMAT_RGBA16_FLOAT,
            usage: historyUsage,
            labelPrefix: vs.labelSuffix + label,
            seedZeros: true,
          },
          vs.scopeViewKey,
          !frameSkipTemporal,
        );
        if (!acquired.ok) return undefined;
        const slot = acquired.value;
        if (slot.historyValid || !colorSlot?.historyValid || frameResetReason !== undefined)
          return slot;

        // DRS can resize the write pair without invalidating the last submitted input.
        // The pool retains that read until submission and discards the new pair on abort.
        const previous = historyPool.peek(key, vs.scopeViewKey);
        return previous?.historyValid ? { ...slot, read: previous.read, historyValid: true } : slot;
      };

      const acquireFrameHistorySlots = (
        vs: TsrViewState,
        inW: number,
        inH: number,
        outW: number,
        outH: number,
        histW: number,
        histH: number,
      ): void => {
        const touch = !frameSkipTemporal;
        const cRes = historyPool.acquire(
          vs.colorKey,
          {
            width: histW,
            height: histH,
            format: hdrFormat,
            usage: historyUsage,
            labelPrefix: `${vs.labelSuffix}tsr-history-color-`,
            seedZeros: true,
          },
          vs.scopeViewKey,
          touch,
        );
        const sRes = historyPool.acquire(
          vs.stabKey,
          {
            width: histW,
            height: histH,
            format: TEXTURE_FORMAT_RGBA8_UNORM,
            usage: historyUsage,
            labelPrefix: `${vs.labelSuffix}tsr-history-stability-`,
            seedZeros: true,
          },
          vs.scopeViewKey,
          touch,
        );
        colorSlot = cRes.ok ? cRes.value : undefined;
        stabSlot = sRes.ok ? sRes.value : undefined;
        dilatedSlot = acquireAnalysisSlot(
          vs,
          vs.dilatedKey,
          'tsr-history-dilated-',
          leanTemporal ? inW : histW,
          leanTemporal ? inH : histH,
        );
        guideSlot = acquireAnalysisSlot(vs, vs.guideKey, 'tsr-guide-', outW, outH);
        moireSlot = graphMoireActive
          ? acquireAnalysisSlot(
              vs,
              vs.moireKey,
              'tsr-moire-',
              leanTemporal ? inW : outW,
              leanTemporal ? inH : outH,
            )
          : undefined;
        coverageSlot = graphThinGeometryActive
          ? thinGeometryController.acquireCoverageSlot(
              historyPool,
              vs.coverageKey,
              vs.scopeViewKey,
              vs.labelSuffix,
              outW,
              outH,
              historyUsage,
              touch,
            )
          : undefined;
      };

      const ensureSlots = (frame: KernelStandardPipelineFrame): void => {
        if (framePreparedFor === frame) return;
        const vs = beginFrameEpochAndCleanPendingView();
        frameViewState = vs;
        frameSkipTemporal = frame.camera.skipTemporal === true;
        const outW = Math.max(1, frame.width | 0);
        const outH = Math.max(1, frame.height | 0);
        const effScale = frame.renderScale ?? renderScale;
        const inExt = resolveRenderScaledExtent(outW, outH, effScale, frame.fixedSceneScale);
        const inW = inExt.width;
        const inH = inExt.height;
        const scaleRes = resolveTsrEffectiveHistoryScale({
          outputWidth: outW,
          outputHeight: outH,
          inputWidth: inW,
          inputHeight: inH,
          requestedHistoryScale: historyScale,
          hdrBpp,
          leanTemporal,
          hasTranslucentResponse: hasInPlaceTransparentResponse,
          resurrection,
          flickering: graphMoireActive,
          thinGeometryActive: graphThinGeometryActive,
          maxTextureDimension2D,
          maxHistoryPersistentBytes,
          maxSingleResourceBytes,
        });
        const histW = scaleRes.historyWidth;
        const histH = scaleRes.historyHeight;
        if (scaleRes.effectiveHistoryScale !== installedHistoryScale) {
          options.onGraphInvalidate?.();
        }
        frameInW = inW;
        frameInH = inH;
        frameOutW = outW;
        frameOutH = outH;
        frameHistW = histW;
        frameHistH = histH;
        frameEffRenderScale = effScale;
        frameEffectiveHistoryScale = scaleRes.effectiveHistoryScale;
        frameEffectiveHistoryRatio = scaleRes.effectiveHistoryRatio;
        frameDowngradeReason = scaleRes.downgradeReason;

        const viewId =
          activeViewKey.length > 0 ? activeViewKey : (frame.camera.viewHistoryKey ?? 'default');
        const evalInput = deriveTemporalViewEvaluationInput(frame, outW, outH, viewId);
        frameEvalInput = evalInput;
        const resetReason = evaluateTemporalViewResetReason(evalInput, vs.temporalHistory);
        frameResetReason = resetReason;

        acquireFrameHistorySlots(vs, inW, inH, outW, outH, histW, histH);

        framePersistentBytes = computeTsrHistoryBudget({
          outputWidth: outW,
          outputHeight: outH,
          renderScale: effScale,
          fixedSceneScale: frame.fixedSceneScale,
          historyScale,
          useCompute,
          hdrFormat,
          leanTemporal,
          hasTranslucentResponse: hasInPlaceTransparentResponse,
          resurrection,
          flickering: graphMoireActive,
          thinGeometryActive: graphThinGeometryActive,
          emitHalfOutput,
          spatialActive: graphSpatialActive,
          diagnosticAllocatedBytes: diagnosticController.getAllocatedBytes(),
          maxTextureDimension2D,
          maxHistoryPersistentBytes,
          maxSingleResourceBytes,
          historySamples: configuredHistorySamples,
        }).totalPersistentBytes;

        const historyValid = isTsrSlotHistoryValid(
          diagnosticController.shouldStripHistory(),
          resetReason,
          colorSlot,
          dilatedSlot,
          vs.hasPrevVp,
        );
        frameReset = !historyValid;
        prepareFrameResurrectionRing(vs, inW, inH, histW, histH);
        framePreparedFor = frame;
      };

      const importTex = (
        label: string,
        desc: KernelGraphImportedTextureDesc,
        resolve: (f: KernelStandardPipelineFrame) => TextureId,
      ) =>
        builder.importTexture(label, desc, (f) => {
          ensureSlots(f);
          return resolve(f);
        });

      const importBatch = <K extends string>(
        specs: ReadonlyArray<
          readonly [
            K,
            string,
            KernelGraphImportedTextureDesc,
            (f: KernelStandardPipelineFrame) => TextureId,
          ]
        >,
      ): Result<Record<K, KernelGraphTextureHandle>, KernelError> => {
        const out = {} as Record<K, KernelGraphTextureHandle>;
        for (const [key, label, desc, resolve] of specs) {
          const r = importTex(label, desc, resolve);
          if (!r.ok) return r;
          out[key] = r.value;
        }
        return ok(out);
      };

      const inputSize = tsrInputSize(targets);
      const createTransientBatch = <K extends string>(
        specs: ReadonlyArray<readonly [K, string, GPUTextureFormat, boolean?]>,
      ): Result<Record<K, KernelGraphTextureHandle>, KernelError> => {
        const out = {} as Record<K, KernelGraphTextureHandle>;
        for (const [key, label, format, rasterHistoryPeer] of specs) {
          const r = builder.createTexture(label, {
            format,
            ...(useCompute || !rasterHistoryPeer ? inputSize : {}),
          });
          if (!r.ok) return r;
          out[key] = r.value;
        }
        return ok(out);
      };

      const resSourceIdx = () => frameResSource ?? ((frameResStoreSlot === 0 ? 1 : 0) as 0 | 1);
      const {
        historyColor,
        historyMetadata,
        guideHistory,
        moireHistory,
        dilatedHistory,
        snapshotGuide,
      } = tsrHistoryDescriptors(
        targets,
        hdrFormat,
        installedHistoryScale,
        leanTemporal,
        resurrection,
      );
      const importedRes = importBatch([
        [
          'histColorRead',
          `${name}.hist-color-read`,
          historyColor,
          () => colorSlot?.read ?? (0 as never),
        ],
        [
          'histColorWrite',
          `${name}.hist-color-write`,
          historyColor,
          () => colorSlot?.write ?? (0 as never),
        ],
        [
          'histStabRead',
          `${name}.hist-stab-read`,
          historyMetadata,
          () => stabSlot?.read ?? (0 as never),
        ],
        [
          'histStabWrite',
          `${name}.hist-stab-write`,
          historyMetadata,
          () => stabSlot?.write ?? (0 as never),
        ],
        [
          'dilatedRead',
          `${name}.dilated-read`,
          dilatedHistory,
          () => dilatedSlot?.read ?? (0 as never),
        ],
        [
          'dilatedWrite',
          `${name}.dilated-write`,
          dilatedHistory,
          () => dilatedSlot?.write ?? (0 as never),
        ],
        ['guideRead', `${name}.guide-read`, guideHistory, () => guideSlot?.read ?? (0 as never)],
        ['guideWrite', `${name}.guide-write`, guideHistory, () => guideSlot?.write ?? (0 as never)],
        [
          'resGuideSrc',
          `${name}.res-source-guide`,
          snapshotGuide,
          () =>
            frameViewState.resurrectionSlots[resSourceIdx()].guideTex ??
            guideSlot?.read ??
            (0 as never),
        ],
        [
          'resColorSrc',
          `${name}.res-source-color`,
          historyColor,
          () =>
            frameViewState.resurrectionSlots[resSourceIdx()].colorTex ??
            colorSlot?.read ??
            (0 as never),
        ],
        [
          'resStabSrc',
          `${name}.res-source-stab`,
          historyMetadata,
          () =>
            frameViewState.resurrectionSlots[resSourceIdx()].metadataTex ??
            stabSlot?.read ??
            (0 as never),
        ],
        [
          'resGuideDst',
          `${name}.res-store-guide`,
          snapshotGuide,
          () =>
            frameStagedResTextures?.guideTex ??
            frameViewState.resurrectionSlots[frameResStoreSlot].guideTex ??
            (0 as never),
        ],
        [
          'resColorDst',
          `${name}.res-store-color`,
          historyColor,
          () =>
            frameStagedResTextures?.colorTex ??
            frameViewState.resurrectionSlots[frameResStoreSlot].colorTex ??
            (0 as never),
        ],
        [
          'resStabDst',
          `${name}.res-store-stab`,
          historyMetadata,
          () =>
            frameStagedResTextures?.metadataTex ??
            frameViewState.resurrectionSlots[frameResStoreSlot].metadataTex ??
            (0 as never),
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
        resGuideSrc,
        resColorSrc,
        resStabSrc,
        resGuideDst,
        resColorDst,
        resStabDst,
      } = importedRes.value;
      const importOptionalHistoryHandles = (): Result<
        {
          readonly moire: Record<'moireRead' | 'moireWrite', KernelGraphTextureHandle> | undefined;
          readonly coverageReadHandle: KernelGraphTextureHandle | undefined;
          readonly coverageWriteHandle: KernelGraphTextureHandle | undefined;
        },
        KernelError
      > => {
        const moire = graphMoireActive
          ? importBatch([
              [
                'moireRead',
                `${name}.moire-read`,
                moireHistory,
                () => moireSlot?.read ?? (0 as never),
              ],
              [
                'moireWrite',
                `${name}.moire-write`,
                moireHistory,
                () => moireSlot?.write ?? (0 as never),
              ],
            ])
          : undefined;
        if (moire !== undefined && !moire.ok) return moire;
        if (!graphThinGeometryActive) {
          return ok({
            moire: moire?.value,
            coverageReadHandle: undefined,
            coverageWriteHandle: undefined,
          });
        }
        const cr = importTex(
          `${name}.coverage-read`,
          { format: 'rgba8unorm' },
          () => coverageSlot?.read ?? (0 as never),
        );
        if (!cr.ok) return cr;
        const cw = importTex(
          `${name}.coverage-write`,
          { format: 'rgba8unorm' },
          () => coverageSlot?.write ?? (0 as never),
        );
        if (!cw.ok) return cw;
        return ok({
          moire: moire?.value,
          coverageReadHandle: cr.value,
          coverageWriteHandle: cw.value,
        });
      };
      const optionalHistory = importOptionalHistoryHandles();
      if (!optionalHistory.ok) return optionalHistory;
      const { moire, coverageReadHandle, coverageWriteHandle } = optionalHistory.value;

      const resolveVelAndOpaqueGuide = (): Result<
        {
          readonly velInputHandle: KernelGraphTextureHandle;
          readonly opaqueGuide: KernelGraphTextureHandle | undefined;
          readonly halfColorTex?: KernelGraphTextureHandle | undefined;
          readonly dilatedCurrent: KernelGraphTextureHandle;
        },
        KernelError
      > => {
        let velHandle: KernelGraphTextureHandle;
        if (sceneVelHandle !== undefined) {
          velHandle = sceneVelHandle;
        } else {
          const fbRes = importTex(
            `${name}.fallback-vel`,
            { format: 'r32uint', ...targets.sceneExtent },
            () => ensureFallbackVelTex(frameInW, frameInH),
          );
          if (!fbRes.ok) return fbRes;
          velHandle = fbRes.value;
        }
        let opGuide: KernelGraphTextureHandle | undefined;
        const preOpaqueGuide = targets.extras?.[TSR_OPAQUE_GUIDE_EXTRA_SLOT];
        if (preOpaqueGuide !== undefined) {
          opGuide = preOpaqueGuide;
        } else if (graphMoireActive) {
          const opaqueGuideRes = builder.createTexture('tsr-opaque-guide', {
            format: 'rgba8unorm',
            ...tsrInputSize(targets),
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
        if (emitHalfOutput && useCompute) {
          const halfRes = builder.createTexture('tsr-half-color', {
            format: hdrFormat,
            scale: 0.5,
          });
          if (!halfRes.ok) return halfRes;
          halfTex = halfRes.value;
          targets.setExtra?.('tsr-half-color', halfTex);
          targets.setExtra?.('post-scene-color-half', halfTex);
        }
        let dilCurr: KernelGraphTextureHandle = dilatedWrite;
        if (!leanTemporal) {
          const dcRes = builder.createTexture('tsr-dilated-current', {
            format: 'rgba16float',
            ...inputSize,
          });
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

      const transientRes = createTransientBatch(TSR_ANALYSIS_TARGETS);
      if (!transientRes.ok) return transientRes;
      const {
        dilateEdge,
        decimate,
        analyzeInputGcs,
        composedSceneColor,
        inputGcs,
        historyGcs,
        resurrected,
        reprojectedMoire,
        clampedInput,
        clampedHistory,
        clampEnergy,
        clampDelta,
        resClampedInput,
        resClampedHistory,
        resClampEnergy,
        resClampDelta,
        decision,
      } = transientRes.value;
      let spatialTex: KernelGraphTextureHandle | undefined;
      if (graphSpatialActive) {
        const spRes = builder.createTexture('tsr-spatial', { format: 'rgba8unorm', ...inputSize });
        if (!spRes.ok) return spRes;
        spatialTex = spRes.value;
      }
      const reconstructSpatialInput = spatialTex ?? dilateEdge;

      const publishedAeHandle = findPublishedAutoExposureCandidate(targets);
      let prepareFrameForBuffers: ((frame: KernelStandardPipelineFrame) => void) | undefined;
      const importTsrBuffers = (): Result<
        {
          readonly aeCandidateHandle: KernelGraphBufferHandle;
          readonly tsrParamsBufHandle: KernelGraphBufferHandle;
          readonly exposureHistBufHandle: KernelGraphBufferHandle;
          readonly prevAtomicsBufHandle: KernelGraphBufferHandle | undefined;
          readonly reprojectionFieldBufHandle: KernelGraphBufferHandle | undefined;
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
        let prevAtomicsHandle: KernelGraphBufferHandle | undefined;
        let reprojFieldHandle: KernelGraphBufferHandle | undefined;
        if (useCompute && allowComputeStorageBuffers) {
          const paRes = builder.importBuffer(`${name}.prev-atomics`, (frame) => {
            prepareFrameForBuffers?.(frame);
            return atomicBuffersController.getPrevAtomicsBufferId();
          });
          if (!paRes.ok) return paRes;
          prevAtomicsHandle = paRes.value;
          const rfRes = builder.importBuffer(`${name}.reprojection-field`, (frame) => {
            prepareFrameForBuffers?.(frame);
            return atomicBuffersController.getReprojectionFieldBufferId();
          });
          if (!rfRes.ok) return rfRes;
          reprojFieldHandle = rfRes.value;
        }
        return ok({
          aeCandidateHandle: aeHandle,
          tsrParamsBufHandle: pRes.value,
          exposureHistBufHandle: hRes.value,
          prevAtomicsBufHandle: prevAtomicsHandle,
          reprojectionFieldBufHandle: reprojFieldHandle,
        });
      };
      const bufsRes = importTsrBuffers();
      if (!bufsRes.ok) return bufsRes;
      const {
        aeCandidateHandle,
        tsrParamsBufHandle,
        exposureHistBufHandle,
        prevAtomicsBufHandle,
        reprojectionFieldBufHandle,
      } = bufsRes.value;
      const computeAtomicInitCap = atomicBuffersController.canInstallComputeAtomics();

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

        const atomicExtW = frameInW;
        const atomicExtH = frameInH;
        atomicBuffersController.prepareFrame(
          frameInW,
          frameInH,
          atomicExtW,
          atomicExtH,
          vs.prevInputW,
          vs.prevInputH,
        );
        const prevProducerWasLean =
          historyValid && vs.prevLeanTemporal !== undefined ? vs.prevLeanTemporal : leanTemporal;
        const flagsMask = buildTsrFeatureFlagsMask(
          prevProducerWasLean,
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
          flickering,
          hasTransparent,
          packTsrSecondaryAndQualityWord(
            hasSecondary,
            historyUpdateQuality,
            rejectionAntiAliasingQuality,
            configuredHistorySamples,
          ),
        );
        packTsrFrameParamsMatrices(framePackCtx, frame, vs, frameInW, historyValid, frameResSource);
        paramsF32[19] = frameOutW > 0 ? frameHistW / frameOutW : lastEffectiveHistoryScale;
        const packedValidRect = packTsrTranslucencyConfigParams(
          paramsU32,
          frameInW,
          frameInH,
          hasSeparateTranslucency,
          hasSeparateOpaqueScene,
          hasTranslucencyPixelAnim,
          hasTransparent && !hasSeparateTranslucency,
          translucencyValidRect,
        );
        lastTranslucencyInspection = {
          hasSeparateTranslucency,
          hasSeparateOpaqueScene,
          hasTranslucencyPixelAnimation: hasTranslucencyPixelAnim,
          hasInPlaceTransparentComposite: hasTransparent && !hasSeparateTranslucency,
          capabilityStatus: hasSeparateTranslucency
            ? 'separate-translucency-composed-pre-rejection'
            : hasTransparent
              ? 'in-place-transparent-no-separate-translucency-target'
              : 'opaque-only',
          validRect: packedValidRect,
        };
        paramsU32[83] = ((atomicExtW & 0xffff) | ((atomicExtH & 0xffff) << 16)) >>> 0;

        const bufs = ensureViewGpuBuffers(vs);
        assets.writeBuffer(bufs.tsrParamsBuf, 0, paramsBytes);
        if (useEyeAdapt && !vs.hadGpuExposure) {
          seedHistoryF32[0] = vs.prevGuideExposure;
          seedHistoryF32[1] = vs.resurrectionSlots[0].exposure;
          seedHistoryF32[2] = vs.resurrectionSlots[1].exposure;
          seedHistoryF32[3] = 1;
          assets.writeBuffer(bufs.exposureHistoryBuf, 0, seedHistoryBytes);
        }
      };

      prepareFrameForBuffers = prepareFrameParamsBuffer;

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
        const far = projectionFar(cam) ?? 100;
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
            skipTemporal: frameSkipTemporal,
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
        readonly noAtomicsShader?: ShaderProgramId | undefined;
        readonly reads: readonly KernelGraphTextureRef[];
        readonly writes: readonly KernelGraphTextureHandle[];
        readonly wgX: number;
        readonly wgY: number;
        readonly outputDomain?: boolean;
        readonly historyDomain?: boolean;
        readonly bindVelocity?: boolean;
        readonly prevAtomicsAccess?: 'read' | 'write' | undefined;
        readonly reprojectionFieldAccess?: 'read' | 'write' | undefined;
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
        const computeBufReads: KernelGraphBufferHandle[] = [tsrParamsBufHandle];
        const computeBufWrites: KernelGraphBufferHandle[] = [];
        if (spec.prevAtomicsAccess === 'read' && prevAtomicsBufHandle !== undefined) {
          computeBufReads.push(prevAtomicsBufHandle);
        } else if (spec.prevAtomicsAccess === 'write' && prevAtomicsBufHandle !== undefined) {
          computeBufWrites.push(prevAtomicsBufHandle);
        }
        if (spec.reprojectionFieldAccess === 'read' && reprojectionFieldBufHandle !== undefined) {
          computeBufReads.push(reprojectionFieldBufHandle);
        } else if (
          spec.reprojectionFieldAccess === 'write' &&
          reprojectionFieldBufHandle !== undefined
        ) {
          computeBufWrites.push(reprojectionFieldBufHandle);
        }
        let dispatchProgram: ShaderProgramId = spec.shader;
        return builder.addComputePass(spec.passName, {
          textureReads,
          textureWrites: [...spec.writes],
          bufferReads: computeBufReads,
          ...(computeBufWrites.length > 0 ? { bufferWrites: computeBufWrites } : {}),
          ...(spec.when === undefined ? {} : { when: spec.when }),
          prepare(frame, res) {
            prepareSharedParams(frame, res);
            const atomicsActive =
              allowComputeStorageBuffers && atomicBuffersController.isActiveThisFrame();
            const needsStorage =
              spec.prevAtomicsAccess !== undefined || spec.reprojectionFieldAccess !== undefined;
            dispatchProgram =
              needsStorage && !atomicsActive ? (spec.noAtomicsShader ?? spec.shader) : spec.shader;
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
            if (atomicsActive && spec.prevAtomicsAccess !== undefined) {
              b.bindBuffer(19, atomicBuffersController.getPrevAtomicsBufferId());
            }
            if (atomicsActive && spec.reprojectionFieldAccess !== undefined) {
              b.bindBuffer(20, atomicBuffersController.getReprojectionFieldBufferId());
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
              dispatchProgram,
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
      const composePreRejection = hasSeparateTranslucency || pixelAnimationClampEnabled;
      const effectiveSceneColor = hasSeparateTranslucency ? composedSceneColor : srcColor;
      const moireSceneSource = hasSeparateTranslucency ? inputGcs : srcColor;

      const resolveReconstructVariant = () => {
        const reconstructWgX = leanTemporal ? 16 : 8;
        const reconstructReads: readonly KernelGraphTextureRef[] = [
          effectiveSceneColor,
          dilatedCurrent,
          histColorRead,
          dilatedRead,
          histStabRead,
          decision,
          secondaryHandle ?? dilatedRead,
          coverageHandle ?? dilatedRead,
          reconstructSpatialInput,
          resColorSrc,
          resStabSrc,
          dilateEdge,
        ];
        if (!useCompute) {
          return {
            reconstructWgX,
            reconstructReads,
            reconstructShader: shaders.reconstruct,
            reconstructNoAtomicsShader: shaders.reconstruct,
            reconstructWrites: [histColorWrite, dilatedWrite, histStabWrite],
          };
        }
        const hasHalf = halfColorTex !== undefined && installedHistoryScale === 1;
        const reconstructShader = leanTemporal
          ? hasHalf
            ? shaders.reconstructHalf
            : shaders.reconstruct
          : hasHalf
            ? shaders.reconstructFullHalf
            : shaders.reconstructFull;
        const reconstructNoAtomicsShader = leanTemporal
          ? hasHalf
            ? shaders.reconstructHalfNoAtomics
            : shaders.reconstructNoAtomics
          : hasHalf
            ? shaders.reconstructFullHalfNoAtomics
            : shaders.reconstructFullNoAtomics;
        const baseWrites = leanTemporal
          ? [histColorWrite, histStabWrite]
          : [histColorWrite, dilatedWrite, histStabWrite];
        const reconstructWrites = hasHalf ? [...baseWrites, halfColorTex] : baseWrites;
        return {
          reconstructWgX,
          reconstructReads,
          reconstructShader,
          reconstructNoAtomicsShader,
          reconstructWrites,
        };
      };
      const {
        reconstructWgX,
        reconstructReads,
        reconstructShader,
        reconstructNoAtomicsShader,
        reconstructWrites,
      } = resolveReconstructVariant();

      const installClearPrevPass = (): Result<void, KernelError> => {
        if (!useCompute || !computeAtomicInitCap.supported || prevAtomicsBufHandle === undefined) {
          return ok(undefined);
        }
        let clearBg: BindingSetId = 0 as BindingSetId;
        return builder.addComputePass('tsr-clear-prev-textures', {
          textureReads: [],
          textureWrites: [],
          bufferReads: [tsrParamsBufHandle],
          bufferWrites: [prevAtomicsBufHandle],
          when: (frame) => {
            prepareFrameParamsBuffer(frame);
            return atomicBuffersController.isActiveThisFrame();
          },
          prepare(frame, res) {
            prepareSharedParams(frame, res);
            const bufs = ensureViewGpuBuffers(frameViewState);
            const b = res.beginBindingSet();
            b.bindBuffer(0, bufs.tsrParamsBuf);
            b.bindBuffer(1, atomicBuffersController.getPrevAtomicsBufferId());
            clearBg = b.finish();
          },
          encode(pass) {
            if (!atomicBuffersController.isActiveThisFrame()) return;
            pass.dispatch(
              shaders.clearPrev,
              clearBg,
              0,
              0,
              Math.ceil(frameInW / 8),
              Math.ceil(frameInH / 8),
              1,
            );
          },
        });
      };

      const buildAnalyzeAndComposeStages = (): Result<void, KernelError>[] => {
        const opaqueIn = separateOpaqueHandle ?? srcColor;
        const decTarget = decimate;
        const list: Result<void, KernelError>[] = [
          addStage({
            passName: 'tsr-analyze',
            shader: shaders.analyze,
            noAtomicsShader: shaders.analyzeNoAtomics,
            reads: [
              opaqueIn,
              dilatedCurrent,
              guideRead,
              moire?.moireRead ?? guideRead,
              dilatedRead,
              coverageHandle ?? dilatedRead,
              dilateEdge,
            ],
            writes: [
              composePreRejection ? analyzeInputGcs : inputGcs,
              historyGcs,
              reprojectedMoire,
              decTarget,
            ],
            wgX: 8,
            wgY: 8,
            prevAtomicsAccess: 'read',
            reprojectionFieldAccess: 'write',
          }),
        ];
        if (composePreRejection) {
          list.push(
            addStage({
              passName: 'tsr-compose-translucency',
              shader: shaders.composeTranslucency,
              reads: [
                opaqueIn,
                separateTransHandle ?? srcColor,
                decTarget,
                transPixelAnimHandle ?? decTarget,
              ],
              writes: [inputGcs, composedSceneColor],
              wgX: 8,
              wgY: 8,
            }),
          );
        }
        return list;
      };

      const prepareFrameThinParams = (
        frame: KernelStandardPipelineFrame,
        gbufferMode: 0 | 1 | 2,
        hasMaterialInput: boolean,
      ): BufferId => {
        prepareFrameParamsBuffer(frame);
        const velProv = sceneVelocityProvider?.() as
          | { hasUnclassifiedMaterialDraws?: () => boolean }
          | undefined;
        return thinGeometryController.writeFrameParams(
          frameViewState.viewKey,
          frameViewState.labelSuffix,
          {
            inW: frameInW,
            inH: frameInH,
            prevInW: frameViewState.prevInputW,
            prevInH: frameViewState.prevInputH,
            gbufferMode,
            historyValid:
              !frameReset &&
              coverageSlot?.historyValid === true &&
              frameViewState.hasCommittedCoverage === true,
            prevUseIntensityLine: frameViewState.prevThinUseLine,
            prevUseTranslucencyBit: frameViewState.prevThinUseTrans,
            hasSeparateTranslucency,
            hasSeparateOpaqueScene,
            hasMaterialInput,
            hasUnclassifiedMaterialDraws: velProv?.hasUnclassifiedMaterialDraws?.() === true,
            frameIndex: frameViewState.tsrFrameIndex,
            depthModel: [
              paramsF32[16] ?? 0,
              paramsF32[17] ?? 0,
              paramsF32[18] ?? 0,
              paramsF32[19] ?? 0,
            ],
            exposureScale: frameCurrExposure * (paramsF32[80] ?? 1),
            transValidRect: lastTranslucencyInspection.validRect,
          },
        );
      };

      const installTsrStagesAndStoreCopies = (): Result<void, KernelError> => {
        const clearRes = installClearPrevPass();
        if (!clearRes.ok) return clearRes;
        const preStages = [
          addStage({
            passName: 'tsr-dilate',
            shader: shaders.dilate,
            noAtomicsShader: shaders.dilateNoAtomics,
            reads: [velInputHandle],
            writes: [dilatedCurrent, dilateEdge],
            wgX: 8,
            wgY: 8,
            bindVelocity: true,
            prevAtomicsAccess: 'write',
            reprojectionFieldAccess: 'write',
          }),
          ...buildAnalyzeAndComposeStages(),
          addStage({
            passName: 'tsr-resurrect-guide',
            shader: shaders.resurrectGuide,
            reads: [dilatedCurrent, resGuideSrc],
            writes: [resurrected],
            wgX: 8,
            wgY: 8,
            when: resurrects,
          }),
        ];
        for (const r of preStages) {
          if (!r.ok) return r;
        }
        // With a zero period Analyze writes zero error into its existing MRT.
        let moireError = reprojectedMoire;
        if (moire !== undefined && opaqueGuide !== undefined) {
          const transientMoire = createTransientBatch(TSR_MOIRE_TARGETS);
          if (!transientMoire.ok) return transientMoire;
          const { moireField, moireRaw, moireUpdate } = transientMoire.value;
          moireError = transientMoire.value.moireError;
          let moireEdgeInput: KernelGraphTextureHandle = dilateEdge;
          let moireMeasureProgram: ShaderProgramId = shaders.moireMeasure;
          let moireMeasureReads: readonly KernelGraphTextureRef[] = [moireField];
          if (
            graphThinGeometryActive &&
            coverageReadHandle !== undefined &&
            coverageWriteHandle !== undefined
          ) {
            const thinRes = thinGeometryController.installGraphPasses({
              builder,
              targets,
              linearSampler,
              tsrParamsBufHandle,
              opaqueIn: separateOpaqueHandle ?? srcColor,
              separateTransHandle,
              dilatedCurrent,
              dilateEdge,
              decimate,
              opaqueGuide,
              depthView,
              coverageRead: coverageReadHandle,
              coverageWrite: coverageWriteHandle,
              getFrameExtent: () => [frameInW, frameInH],
              getTsrParamsBufId: (f) => {
                prepareFrameParamsBuffer(f);
                return ensureViewGpuBuffers(frameViewState).tsrParamsBuf;
              },
              prepareFrameThinParams,
            });
            if (!thinRes.ok) return thinRes;
            moireEdgeInput = thinRes.value.thinGeometryRelaxed;
            moireMeasureProgram = thinRes.value.moireMeasureThinShader;
            moireMeasureReads = [moireField, thinRes.value.thinGeometryRelaxed];
          }
          const moireStages = [
            // Pass 5: tsr-moire-clamp
            addStage({
              passName: 'tsr-moire-clamp',
              shader: shaders.moireClamp,
              reads: [opaqueGuide, reprojectedMoire, moireSceneSource],
              writes: [moireField],
              wgX: 16,
              wgY: 16,
            }),
            // Pass 6: tsr-moire-measure
            addStage({
              passName: 'tsr-moire-measure',
              shader: moireMeasureProgram,
              reads: moireMeasureReads,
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
              reads: [moireUpdate, moireField, reprojectedMoire, historyGcs, moireEdgeInput],
              writes: [moire.moireWrite, moireError],
              wgX: 16,
              wgY: 16,
            }),
          ];
          for (const stage of moireStages) if (!stage.ok) return stage;
        }
        const stageResults = [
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
            noAtomicsShader: shaders.rejectNoAtomics,
            reprojectionFieldAccess: 'write',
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
            writes: [guideWrite, decision],
            wgX: 16,
            wgY: 16,
          }),
          // Pass 14: tsr-spatial (omitted when effective SpatialAA quality is 0)
          ...(spatialTex !== undefined
            ? [
                addStage({
                  passName: 'tsr-spatial',
                  shader: shaders.spatial,
                  reads: [effectiveSceneColor, decision],
                  writes: [spatialTex],
                  wgX: 8,
                  wgY: 8,
                }),
              ]
            : []),
          // Pass 15: tsr-reconstruct (lean 16x8 or full 8x8 when coverage/secondary is bound)
          addStage({
            passName: 'tsr-reconstruct',
            shader: reconstructShader,
            noAtomicsShader: reconstructNoAtomicsShader,
            reprojectionFieldAccess: 'read',
            reads: reconstructReads,
            writes: reconstructWrites,
            wgX: reconstructWgX,
            wgY: 8,
            historyDomain: true,
            onEncoded(frame) {
              const vs = frameViewState;
              const cam = frame.camera;
              const skipTemporal = cam.skipTemporal === true;
              if (skipTemporal) {
                historyPool.unmarkTouched({
                  epochs: [frameTouchEpoch],
                  viewKeys: [vs.scopeViewKey],
                });
                destroyStagedResurrectionTextures(assets, frameStagedResTextures);
                frameStagedResTextures = undefined;
                vs.pendingFrameCommit = undefined;
                if (ownsPool && !ownedPoolManagedExternally) {
                  pendingOwnedAutoEpochs.add(frameTouchEpoch);
                }
                return;
              }
              const currPreExp = resolveFramePreExposure(frame);
              const usedSourceSlot = frameResSource ?? null;
              const usedSourceStoredAt =
                usedSourceSlot !== null
                  ? (vs.resurrectionSlots[usedSourceSlot].storedAt ?? null)
                  : null;
              const pendingResurrection: PendingTsrResurrectionStore | undefined = frameResStoreDue
                ? {
                    slot: frameResStoreSlot,
                    rollingIndex: frameCurrentRollingIndex,
                    viewProjection: Float32Array.from(frameCurrUnjitteredVpScratch),
                    inputWidth: frameInW,
                    inputHeight: frameInH,
                    exposure: frameCurrExposure,
                    preExposure: currPreExp,
                    reset: frameReset,
                    stagedTextures: frameStagedResTextures,
                  }
                : undefined;
              frameStagedResTextures = undefined;
              vs.pendingFrameCommit = {
                touchEpoch: frameTouchEpoch,
                scopeViewKey: vs.scopeViewKey,
                skipTemporal: frameSkipTemporal,
                frameReset,
                rollingIndexCount: frameRollingIndexCount,
                currentFrameRollingIndex: frameCurrentRollingIndex,
                usedSourceSlot,
                usedSourceStoredAt,
                currUnjitteredVp: Float32Array.from(frameCurrUnjitteredVpScratch),
                evalInput: frameEvalInput,
                camPos: [cam.position[0], cam.position[1], cam.position[2]],
                jitterUv: [
                  cam.jitterNdc !== undefined ? cam.jitterNdc[0] * 0.5 : 0,
                  cam.jitterNdc !== undefined ? -cam.jitterNdc[1] * 0.5 : 0,
                ],
                inW: frameInW,
                inH: frameInH,
                outW: frameOutW,
                outH: frameOutH,
                renderScale: frameEffRenderScale,
                fixedSceneScale: frame.fixedSceneScale === true,
                effectiveHistoryScale: frameEffectiveHistoryScale,
                effectiveHistoryRatio: frameEffectiveHistoryRatio,
                downgradeReason: frameDowngradeReason,
                persistentBytes: framePersistentBytes,
                hasTranslucentResponse: hasInPlaceTransparentResponse,
                resetReason: frameResetReason,
                currExposure: frameCurrExposure,
                currPreExposure: currPreExp,
                useEyeAdapt: frameUseEyeAdapt,
                leanTemporal,
                resurrection,
                flickering: graphMoireActive,
                thinCoverageCommitted: graphThinGeometryActive && coverageSlot !== undefined,
                thinUseLine: thinGeometryController.usesIntensityLineBit(),
                thinUseTrans: thinGeometryController.usesTranslucencyBit(),
                pendingResurrection,
              };
              if (ownsPool && !ownedPoolManagedExternally) {
                pendingOwnedAutoEpochs.add(frameTouchEpoch);
              }
            },
          }),
        ];
        for (const r of stageResults) {
          if (!r.ok) return r;
        }
        if (!resurrection) return ok(undefined);
        const copyGuide = builder.addCopyTexturePass('tsr-resurrection-store-guide', {
          source: guideWrite,
          destination: resGuideDst,
          width: () => frameInW,
          height: () => frameInH,
          when: () => frameResStoreDue,
        });
        if (!copyGuide.ok) return copyGuide;
        const copyColor = builder.addCopyTexturePass('tsr-resurrection-store-color', {
          source: histColorWrite,
          destination: resColorDst,
          width: () => frameHistW,
          height: () => frameHistH,
          when: () => frameResStoreDue,
        });
        if (!copyColor.ok) return copyColor;
        return builder.addCopyTexturePass('tsr-resurrection-store-metadata', {
          source: histStabWrite,
          destination: resStabDst,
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
          const resolveWrites =
            resolveEmitsHalf && halfColorTex !== undefined
              ? [finalPublishedColor, halfColorTex]
              : [finalPublishedColor];
          const resolvePassRes = addStage({
            passName: 'tsr-resolve',
            shader: resolveProgram,
            reads: [histColorWrite],
            writes: resolveWrites,
            wgX: 8,
            wgY: 8,
            outputDomain: true,
          });
          if (!resolvePassRes.ok) return resolvePassRes;
        }
        const diagRes = diagnosticController.installPasses(builder, {
          reads: reconstructReads,
          finalColor: histColorWrite,
          linearSampler,
          getParamsBuf: () => ensureViewGpuBuffers(frameViewState).tsrParamsBuf,
          reprojectionFieldHandle: reprojectionFieldBufHandle,
          canBindStorageBuffers: allowComputeStorageBuffers,
          isReprojectionFieldActive: () => atomicBuffersController.isActiveThisFrame(),
          getReprojectionFieldBuf: allowComputeStorageBuffers
            ? () => atomicBuffersController.getReprojectionFieldBufferId()
            : undefined,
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
    getPrevSceneColorTexture(frame: KernelStandardPipelineFrame): TextureId | undefined {
      if (feature.enabled === false || frame.camera.skipTemporal === true) return undefined;
      if (diagnosticController.shouldStripHistory()) return undefined;
      const frameViewKey = frame.camera.viewHistoryKey;
      const hasFrameKey = frameViewKey !== undefined && frameViewKey.length > 0;
      let vs: TsrViewState | undefined;
      if (hasFrameKey && viewStates.has(frameViewKey)) {
        vs = viewStates.get(frameViewKey);
      } else if (hasFrameKey && activeViewKey.length > 0 && activeViewKey !== frameViewKey) {
        return undefined;
      } else {
        vs =
          viewStates.get(activeViewKey) ??
          viewStates.get('default') ??
          viewStates.values().next().value;
      }
      if (vs === undefined || !vs.hasPrevVp || vs.accumulatedFrameCount < 1) return undefined;
      const outW = Math.max(1, frame.width | 0);
      const outH = Math.max(1, frame.height | 0);
      const viewId = hasFrameKey
        ? frameViewKey
        : activeViewKey.length > 0
          ? activeViewKey
          : 'default';
      const evalInput = deriveTemporalViewEvaluationInput(frame, outW, outH, viewId);
      if (evaluateTemporalViewResetReason(evalInput, vs.temporalHistory) !== undefined) {
        return undefined;
      }
      const slot = historyPool.peek(vs.colorKey, vs.scopeViewKey);
      return slot?.historyValid === true ? slot.read : undefined;
    },
    setActiveViewKey(viewKey: string) {
      activeViewKey = viewKey;
    },
    setCameraQuality(preset) {
      if (cameraPreset === preset) return;
      if (cameraPreset === undefined) {
        hostQuality = {
          ...initCfg,
          historyScale,
          historyUpdateQuality,
          rejectionAntiAliasingQuality,
          reprojectionField: reprojectionFieldEnabled,
          resurrection,
          flickering,
        };
      }
      cameraPreset = preset;
      const settings =
        preset === undefined
          ? hostQuality
          : resolveTsrInitialRuntimeConfig(
              { qualityPreset: preset },
              useCompute,
              resurrectionInterval,
            );
      historyScale = settings.historyScale;
      historyUpdateQuality = settings.historyUpdateQuality;
      rejectionAntiAliasingQuality = settings.rejectionAntiAliasingQuality;
      reprojectionFieldEnabled = settings.reprojectionField;
      resurrection = settings.resurrection;
      flickering = settings.flickering;
      options.onGraphInvalidate?.();
    },
    getFlickering() {
      return flickering;
    },
    setReprojectionField(enabled: boolean) {
      reprojectionFieldEnabled = enabled;
    },
    getReprojectionField() {
      return reprojectionFieldEnabled;
    },
    setThinGeometryDetection(enabled: boolean) {
      const changed = thinGeometryController.setRequested(enabled);
      thinGeometryEnabled = thinGeometryController.isActive();
      if (!thinGeometryEnabled) {
        for (const vs of viewStates.values()) {
          historyPool.release(vs.coverageKey, vs.scopeViewKey);
          vs.hasCommittedCoverage = false;
        }
      }
      if (changed) options.onGraphInvalidate?.();
    },
    getThinGeometryDetection() {
      return thinGeometryController.isActive();
    },
    setThinGeometryShadingRange(range: TsrThinGeometryShadingRange): boolean {
      return thinGeometryController.setShadingRange(range);
    },
    getThinGeometryShadingRange(): TsrThinGeometryShadingRange {
      return thinGeometryController.getShadingRange();
    },
    setThinGeometryMinKeepLineContrast(value: number): boolean {
      return thinGeometryController.setMinKeepLineContrast(value);
    },
    setThinGeometryTranslucencyRejectionThreshold(value: number): boolean {
      return thinGeometryController.setTranslucencyRejectionThreshold(value);
    },
    inspectThinGeometry(): TsrThinGeometryInspection {
      return thinGeometryController.inspect();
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
      const snap = computeTsrHistoryBudget({
        outputWidth: lastOutW,
        outputHeight: lastOutH,
        renderScale: hasMeasuredOutputSize ? lastCommittedRenderScale : renderScale,
        fixedSceneScale: lastFixedSceneScale,
        historyScale: next,
        useCompute,
        hdrFormat,
        leanTemporal: lastLeanTemporal,
        hasTranslucentResponse: lastHasTranslucentResponse,
        resurrection,
        flickering: flickering || thinGeometryController.isActive(),
        diagnosticAllocatedBytes: diagnosticController.getAllocatedBytes(),
        maxTextureDimension2D,
        maxHistoryPersistentBytes,
        maxSingleResourceBytes,
        historySamples: configuredHistorySamples,
      });
      lastEffectiveHistoryScale = snap.historyScale;
      options.onGraphInvalidate?.();
      return true;
    },
    getHistoryScale(): 1 | 2 {
      return historyScale;
    },
    getEffectiveHistoryScale(): 1 | 2 {
      return this.inspectHistoryBudget().historyScale;
    },
    getEffectiveHistoryRatio(): number {
      return this.inspectHistoryBudget().effectiveHistoryRatio;
    },
    getHistoryScaleDowngradeReason(): TsrHistoryScaleDowngradeReason {
      return this.inspectHistoryBudget().downgradeReason;
    },
    setHistoryUpdateQuality(quality: TsrHistoryUpdateQuality): boolean {
      if (historyUpdateQuality === quality) return false;
      const prevSpatial =
        resolveEffectiveSpatialAaQuality(historyUpdateQuality, rejectionAntiAliasingQuality) > 0;
      historyUpdateQuality = quality;
      const nextSpatial =
        resolveEffectiveSpatialAaQuality(historyUpdateQuality, rejectionAntiAliasingQuality) > 0;
      if (prevSpatial !== nextSpatial) options.onGraphInvalidate?.();
      return true;
    },
    getHistoryUpdateQuality(): TsrHistoryUpdateQuality {
      return historyUpdateQuality;
    },
    setRejectionAntiAliasingQuality(quality: TsrRejectionAntiAliasingQuality): boolean {
      const next: TsrRejectionAntiAliasingQuality = quality <= 0 ? 0 : quality === 1 ? 1 : 2;
      if (rejectionAntiAliasingQuality === next) return false;
      const prevSpatial =
        resolveEffectiveSpatialAaQuality(historyUpdateQuality, rejectionAntiAliasingQuality) > 0;
      rejectionAntiAliasingQuality = next;
      const nextSpatial =
        resolveEffectiveSpatialAaQuality(historyUpdateQuality, rejectionAntiAliasingQuality) > 0;
      if (prevSpatial !== nextSpatial) options.onGraphInvalidate?.();
      return true;
    },
    getRejectionAntiAliasingQuality(): TsrRejectionAntiAliasingQuality {
      return rejectionAntiAliasingQuality;
    },
    getEffectiveSpatialAaIterations(): 0 | 3 | 8 {
      return spatialAaQualityToIterations(
        resolveEffectiveSpatialAaQuality(historyUpdateQuality, rejectionAntiAliasingQuality),
      );
    },
    inspectHistoryBudget(
      outputWidth?: number,
      outputHeight?: number,
      renderScaleOverride?: number,
    ): TsrHistoryBudgetInspection {
      const activeVs = viewStates.get(activeViewKey);
      const committedVs = activeVs?.hasCommittedFrame ? activeVs : undefined;
      return computeTsrHistoryBudget(
        {
          outputWidth: outputWidth ?? committedVs?.committedOutW ?? lastOutW,
          outputHeight: outputHeight ?? committedVs?.committedOutH ?? lastOutH,
          renderScale:
            renderScaleOverride ??
            committedVs?.committedRenderScale ??
            (hasMeasuredOutputSize ? lastCommittedRenderScale : renderScale),
          fixedSceneScale:
            renderScaleOverride === undefined &&
            (committedVs?.committedFixedSceneScale ?? lastFixedSceneScale),
          historyScale,
          useCompute,
          hdrFormat: resolvedColorFormat.requestedFormat,
          supportsAlpha: options.supportsAlpha,
          rg11b10ufloatRenderable: options.rg11b10ufloatRenderable,
          leanTemporal: committedVs?.prevLeanTemporal ?? lastLeanTemporal,
          hasTranslucentResponse:
            committedVs?.committedHasTranslucentResponse ?? lastHasTranslucentResponse,
          resurrection,
          flickering: flickering || thinGeometryController.isActive(),
          thinGeometryActive: thinGeometryController.isActive(),
          emitHalfOutput,
          spatialActive:
            resolveEffectiveSpatialAaQuality(historyUpdateQuality, rejectionAntiAliasingQuality) >
            0,
          diagnosticAllocatedBytes: diagnosticController.getAllocatedBytes(),
          maxTextureDimension2D,
          maxHistoryPersistentBytes,
          maxSingleResourceBytes,
          historySamples: configuredHistorySamples,
        },
        committedVs?.committedPersistentBytes ?? lastPersistentBytes,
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
    setTranslucencyValidRect(rect: TsrTranslucencyValidRect | undefined): void {
      translucencyValidRect = rect;
    },
    inspectTranslucency(): TsrTranslucencyInspection {
      return lastTranslucencyInspection;
    },
    inspectAtomicOcclusion(): TsrAtomicOcclusionInspection {
      return atomicBuffersController.inspect();
    },
    getHistoryPool(): TemporalHistoryPool {
      return historyPool;
    },
    commitPendingFrames(epochs?: Iterable<number>): void {
      historyPool.advanceFrame(epochs !== undefined ? { epochs } : undefined);
    },
    discardPendingFrames(epochs?: Iterable<number>): void {
      historyPool.discardPendingFrame(epochs !== undefined ? { epochs } : undefined);
    },
    inspectResurrection(viewKey?: string): TsrResurrectionInspection {
      const targetVs =
        viewKey !== undefined
          ? viewStates.get(viewKey)
          : (viewStates.get(activeViewKey) ?? viewStates.values().next().value);
      const countedViews =
        viewKey !== undefined
          ? targetVs !== undefined
            ? [targetVs]
            : []
          : [...viewStates.values()];
      return buildTsrResurrectionInspection({
        enabled: resurrection,
        resurrectionInterval,
        hdrFormat,
        captures: resurrectionCaptures,
        lastOutW,
        lastOutH,
        renderScale,
        effectiveHistoryScale: lastEffectiveHistoryScale,
        targetVs,
        countedViews,
      });
    },
    getLastResetReason() {
      return lastResetReason;
    },
    getResidentHistoryTextureCount() {
      let total = 0;
      for (const vs of viewStates.values()) total += countViewHistoryTextures(vs);
      return total;
    },
    inspectResidentTextureLifecycle(): TsrResidentTextureLifecycleInspection {
      const atom = atomicBuffersController.inspect();
      return buildTsrResidentTextureLifecycleInspection({
        useCompute,
        resolvedColorFormat,
        views: Array.from(viewStates.values(), (vs) => ({
          scopeViewKey: vs.scopeViewKey,
          historyKeys: [
            vs.colorKey,
            vs.stabKey,
            vs.dilatedKey,
            vs.guideKey,
            vs.moireKey,
            vs.coverageKey,
          ],
          resurrectionSlots: vs.resurrectionSlots,
          stagedResurrection: vs.pendingFrameCommit?.pendingResurrection?.stagedTextures,
        })),
        peekEntryLifecycle: (k, vk) => historyPool.peekEntryLifecycle(k, vk),
        atomicActive: atom.active,
        prevAtomicsBytes: atom.prevAtomicsBytes,
        reprojectionFieldBytes: atom.reprojectionFieldBytes,
        diagnosticAllocatedBytes: diagnosticController.getAllocatedBytes(),
      });
    },
    getResidentAuxiliaryResourceCount() {
      let total = thinGeometryController.getResidentAuxiliaryResourceCount();
      for (const vs of viewStates.values()) {
        if (vs.opaqueParamsBuf !== undefined) total += 1;
        if (vs.tsrParamsBuf !== undefined) total += 1;
        if (vs.exposureHistoryBuf !== undefined) total += 1;
      }
      const atom = atomicBuffersController.inspect();
      if (atom.active && atom.prevAtomicsBytes > 0) total += 1;
      if (atom.active && atom.reprojectionFieldBytes > 0) total += 1;
      if (dummyEyeAdaptBuf !== undefined) total += 1;
      if (fallbackVelTex !== undefined) total += 1;
      if (diagnosticController.getAllocatedBytes() > 0) total += 1;
      return total;
    },
    releaseHistory(viewKey?: string) {
      let released = 0;
      if (viewKey === undefined) {
        for (const vs of viewStates.values()) released += releaseViewHistoryTextures(vs);
      } else {
        const target = viewStates.get(viewKey);
        if (target !== undefined) {
          released += releaseViewHistoryTextures(target);
          if (viewKey !== activeViewKey) viewStates.delete(viewKey);
        }
      }
      let remainingViewTextures = 0;
      for (const vs of viewStates.values()) remainingViewTextures += countViewHistoryTextures(vs);
      if (remainingViewTextures === 0) {
        if (diagnosticController.clear()) options.onGraphInvalidate?.();
      }
      if (viewKey === undefined || remainingViewTextures === 0) {
        released += atomicBuffersController.releaseTransientBuffers();
        released += thinGeometryController.releaseAuxiliaryResources();
        if (dummyEyeAdaptBuf !== undefined) {
          assets.destroyBuffer(dummyEyeAdaptBuf);
          dummyEyeAdaptBuf = undefined;
          released += 1;
        }
        if (fallbackVelTex !== undefined) {
          assets.destroyTexture(fallbackVelTex);
          fallbackVelTex = undefined;
          released += 1;
        }
      }
      for (const vs of viewStates.values()) {
        if (viewKey === undefined || vs.viewKey === viewKey) vs.prevLeanTemporal = undefined;
      }
      if (released > 0) lastResetReason = 'discontinuity';
      return released;
    },
    resetHistory() {
      pendingOwnedAutoEpochs.clear();
      for (const vs of viewStates.values()) {
        historyPool.invalidate(vs.colorKey, vs.scopeViewKey);
        historyPool.invalidate(vs.stabKey, vs.scopeViewKey);
        historyPool.invalidate(vs.dilatedKey, vs.scopeViewKey);
        historyPool.invalidate(vs.guideKey, vs.scopeViewKey);
        historyPool.invalidate(vs.moireKey, vs.scopeViewKey);
        historyPool.invalidate(vs.coverageKey, vs.scopeViewKey);
        discardPendingTsrViewState(assets, vs);
        vs.resurrectionSlots[0].storedAt = undefined;
        vs.resurrectionSlots[0].rollingIndex = undefined;
        vs.resurrectionSlots[1].storedAt = undefined;
        vs.resurrectionSlots[1].rollingIndex = undefined;
        vs.resurrectionFrame = 0;
        vs.accumulatedFrameCount = 0;
        vs.lastFrameRollingIndex = 0;
        vs.lastUsedSourceSlot = null;
        vs.lastUsedSourceStoredAt = null;
        vs.lastCommittedStoreSlot = null;
        vs.temporalHistory.hasSubmitted = false;
        vs.hasPrevVp = false;
        vs.hasCommittedFrame = false;
        vs.hasCommittedCoverage = false;
        vs.prevLeanTemporal = undefined;
        vs.hadGpuExposure = false;
      }
      lastResetReason = 'discontinuity';
    },
    dispose() {
      historyPool.unregisterCommitHook(commitHookKey);
      historyPool.unregisterDiscardHook(commitHookKey);
      pendingOwnedAutoEpochs.clear();
      for (const id of shaders.all) assets.destroyShaderProgram(id);
      diagnosticController.clear();
      atomicBuffersController.dispose();
      resolveRegistrar.dispose();
      thinGeometryController.dispose();
      assets.destroySampler(linearSampler);
      for (const vs of viewStates.values()) {
        discardPendingTsrViewState(assets, vs);
        destroyTsrResurrectionSlot(assets, vs.resurrectionSlots[0]);
        destroyTsrResurrectionSlot(assets, vs.resurrectionSlots[1]);
        destroyViewGpuBuffers(vs);
        if (!ownsPool) {
          historyPool.release(vs.colorKey, vs.scopeViewKey);
          historyPool.release(vs.stabKey, vs.scopeViewKey);
          historyPool.release(vs.dilatedKey, vs.scopeViewKey);
          historyPool.release(vs.guideKey, vs.scopeViewKey);
          historyPool.release(vs.moireKey, vs.scopeViewKey);
          historyPool.release(vs.coverageKey, vs.scopeViewKey);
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
      if (ownsPool) {
        historyPool.dispose();
      }
    },
  });
}
