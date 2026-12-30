import type { KernelRenderFeature, KernelRenderFeatureStage } from '../kernel-interfaces.js';
import type { BufferId, TextureId } from '../kernel-primitives.js';
import type { TemporalHistoryPool } from '../temporal-history.js';
import type { KernelStandardCameraInput, KernelStandardPipelineFrame } from '../types.js';
import type { TaaSceneVelocitySource, TemporalViewResetReason } from './taa-feature.js';
import type { TemporalUpscalerAtomicOcclusionInspection } from './temporal-upscaler-atomic-buffers.js';
import type {
  TemporalUpscalerDiagnosticCaptureConfig,
  TemporalUpscalerDiagnosticCaptureStatus,
  TemporalUpscalerHistoryBudgetInspection,
  TemporalUpscalerResidentTextureLifecycleInspection,
} from './temporal-upscaler-feature-diagnostics.js';
import type {
  TemporalUpscalerHistoryScaleDowngradeReason,
  TemporalUpscalerHistoryUpdateQuality,
  TemporalUpscalerQualityPreset,
  TemporalUpscalerRejectionAntiAliasingQuality,
} from './temporal-upscaler-history-quota.js';
import type {
  TemporalUpscalerResurrectionSlotInspection,
  TemporalUpscalerTranslucencyInspection,
  TemporalUpscalerTranslucencyValidRect,
} from './temporal-upscaler-resurrection-ring.js';
import type {
  TemporalUpscalerThinGeometryConfigOptions,
  TemporalUpscalerThinGeometryInspection,
  TemporalUpscalerThinGeometryShadingRange,
} from './temporal-upscaler-thin-geometry.js';

export const TEMPORAL_UPSCALER_RASTER_ATTACHMENT_BYTES_PER_SAMPLE = 32;

export interface TemporalUpscalerRasterCapabilityInput {
  readonly rgba16floatRenderable?: boolean | undefined;
  readonly maxColorAttachments?: number | undefined;
  readonly maxColorAttachmentBytesPerSample?: number | undefined;
}

export interface TemporalUpscalerCapabilityInput extends TemporalUpscalerRasterCapabilityInput {
  readonly compute?: boolean | undefined;
  readonly storageTexture?: boolean | undefined;
}

/** True when the device supports compute + storage-texture TemporalUpscaler. */
export function usesTemporalUpscalerCompute(caps: {
  readonly compute?: boolean | undefined;
  readonly storageTexture?: boolean | undefined;
}): boolean {
  return caps.compute === true && caps.storageTexture === true;
}

/** Authoritative raster capability pre-check. */
export function supportsTemporalUpscalerRaster(
  caps: TemporalUpscalerRasterCapabilityInput,
): boolean {
  return (
    caps.rgba16floatRenderable === true &&
    (caps.maxColorAttachments ?? 0) >= 4 &&
    (caps.maxColorAttachmentBytesPerSample ??
      TEMPORAL_UPSCALER_RASTER_ATTACHMENT_BYTES_PER_SAMPLE) >=
      TEMPORAL_UPSCALER_RASTER_ATTACHMENT_BYTES_PER_SAMPLE
  );
}

/** True when the device supports either compute TemporalUpscaler or raster fallback TemporalUpscaler. */
export function supportsTemporalUpscalerCapabilities(
  caps: TemporalUpscalerCapabilityInput,
): boolean {
  return usesTemporalUpscalerCompute(caps) || supportsTemporalUpscalerRaster(caps);
}

export function resolveTemporalUpscalerExposure(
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

export function resolveFramePreExposure(frame: KernelStandardPipelineFrame): number {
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

export function resolveFrameOneOverPreExposure(frame: KernelStandardPipelineFrame): number {
  if (
    frame.oneOverPreExposure !== undefined &&
    Number.isFinite(frame.oneOverPreExposure) &&
    frame.oneOverPreExposure > 0
  ) {
    return frame.oneOverPreExposure;
  }
  return 1.0 / resolveFramePreExposure(frame);
}

export interface TemporalUpscalerResurrectionInspection {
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
  readonly slots: readonly [
    TemporalUpscalerResurrectionSlotInspection,
    TemporalUpscalerResurrectionSlotInspection,
  ];
}

export interface TemporalUpscalerKernelFeatureOptions
  extends TemporalUpscalerThinGeometryConfigOptions {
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
  /** Committed frames between persistent resurrection snapshots (prime default `31`). */
  readonly resurrectionInterval?: number | undefined;
  /** Optional provider returning the GPU Auto-Exposure candidate buffer (`vec4<f32>`). */
  readonly eyeAdaptationSource?: (() => BufferId | undefined) | undefined;
  /** Optional provider returning the authoritative `View` 1408B UBO from `scene-velocity-feature`. */
  readonly sceneVelocityProvider?: (() => TaaSceneVelocitySource | undefined) | undefined;
  /** When true, emit fused half-res HDR output from `temporal_upscaler_reconstruct` into `targets.extras['post-scene-color-half']`. */
  readonly emitHalfOutput?: boolean | undefined;
  /** When false (e.g. WebGL2), runs the 15-pass raster fragment TemporalUpscaler fallback instead of compute + storage textures. */
  readonly supportsCompute?: boolean | undefined;
  /** Raster fallback capability gate: device supports rendering to `rgba16float` targets. */
  readonly rgba16floatRenderable?: boolean | undefined;
  /** Raster fallback capability gate: device max MRT color attachments (TemporalUpscaler requires `>= 4`). */
  readonly maxColorAttachments?: number | undefined;
  /** Raster fallback capability gate: device max color attachment bytes per sample (TemporalUpscaler requires `>= 32`). */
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
  /** Output-domain history resolution multiplier (`1` = 100% default, `2` = 200% / 4x pixels with `temporal-upscaler-resolve`). */
  readonly historyScale?: 1 | 2 | undefined;
  /** Optional scalability preset setting default historyScale, updateQuality, and spatial AA iterations. */
  readonly qualityPreset?: TemporalUpscalerQualityPreset | undefined;
  /** History update kernel quality (`'low'`/`'medium'` = 5-tap PLUS; `'high'`/`'epic'` = PLUS_MOVE_FAR). */
  readonly historyUpdateQuality?: TemporalUpscalerHistoryUpdateQuality | undefined;
  /** Spatial anti-aliasing quality (`0` = off, `1` = 3 iterations, `2` = 8 iterations). */
  readonly rejectionAntiAliasingQuality?: TemporalUpscalerRejectionAntiAliasingQuality | undefined;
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

export interface TemporalUpscalerKernelFeatureHandle {
  /** Post-opaque feature capturing `temporal-upscaler-opaque-guide` before SSR, reflections, fog, water, and translucency. */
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
  setCameraQuality(preset: TemporalUpscalerQualityPreset | undefined): void;
  getFlickering(): boolean;
  setReprojectionField(enabled: boolean): void;
  getReprojectionField(): boolean;
  setThinGeometryDetection(enabled: boolean): void;
  getThinGeometryDetection(): boolean;
  setThinGeometryShadingRange(range: TemporalUpscalerThinGeometryShadingRange): boolean;
  getThinGeometryShadingRange(): TemporalUpscalerThinGeometryShadingRange;
  setThinGeometryMinKeepLineContrast(value: number): boolean;
  setThinGeometryTranslucencyRejectionThreshold(value: number): boolean;
  inspectThinGeometry(): TemporalUpscalerThinGeometryInspection;
  setPixelAnimationClamping(enabled: boolean): void;
  getPixelAnimationClamping(): boolean;
  setHistoryScale(scale: 1 | 2): boolean;
  getHistoryScale(): 1 | 2;
  getEffectiveHistoryScale(): 1 | 2;
  getEffectiveHistoryRatio(): number;
  getHistoryScaleDowngradeReason(): TemporalUpscalerHistoryScaleDowngradeReason;
  setHistoryUpdateQuality(quality: TemporalUpscalerHistoryUpdateQuality): boolean;
  getHistoryUpdateQuality(): TemporalUpscalerHistoryUpdateQuality;
  setRejectionAntiAliasingQuality(quality: TemporalUpscalerRejectionAntiAliasingQuality): boolean;
  getRejectionAntiAliasingQuality(): TemporalUpscalerRejectionAntiAliasingQuality;
  getEffectiveSpatialAaIterations(): 0 | 3 | 8;
  inspectHistoryBudget(
    outputWidth?: number,
    outputHeight?: number,
    renderScaleOverride?: number,
  ): TemporalUpscalerHistoryBudgetInspection;
  armDiagnosticCapture(config: TemporalUpscalerDiagnosticCaptureConfig): boolean;
  clearDiagnosticCapture(): boolean;
  recycleDiagnosticCapture(): number;
  getDiagnosticCaptureStatus(): TemporalUpscalerDiagnosticCaptureStatus;
  setTranslucencyValidRect(rect: TemporalUpscalerTranslucencyValidRect | undefined): void;
  inspectTranslucency(): TemporalUpscalerTranslucencyInspection;
  inspectResurrection(viewKey?: string): TemporalUpscalerResurrectionInspection;
  inspectAtomicOcclusion(): TemporalUpscalerAtomicOcclusionInspection;
  getHistoryPool(): TemporalHistoryPool;
  commitPendingFrames(epochs?: Iterable<number>): void;
  discardPendingFrames(epochs?: Iterable<number>): void;
  getLastResetReason(): TemporalViewResetReason | undefined;
  /** Counts currently allocated persistent TemporalUpscaler history & resurrection textures across views. */
  getResidentHistoryTextureCount(): number;
  /** Inspects real committed vs pre-submit staged textures, atomics, resurrection, and effective format/path. */
  inspectResidentTextureLifecycle(): TemporalUpscalerResidentTextureLifecycleInspection;
  /** Counts resident per-view uniform/exposure buffers, transient atomics, and fallback/dummy auxiliary resources. */
  getResidentAuxiliaryResourceCount(): number;
  /** Returns the previous committed unjittered linear-HDR TemporalUpscaler history texture when valid for `frame`, or `undefined` when unavailable/reset. */
  getPrevSceneColorTexture(frame: KernelStandardPipelineFrame): TextureId | undefined;
  /** Releases all persistent TemporalUpscaler history, resurrection, and diagnostic textures while keeping shaders ready for re-enable. */
  releaseHistory(viewKey?: string): number;
  resetHistory(): void;
  dispose(): void;
}
