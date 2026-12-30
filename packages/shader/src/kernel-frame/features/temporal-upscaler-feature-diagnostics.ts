import { deriveGroup0LayoutFromWgsl } from '../../kernel/features-wgsl/temporal-upscaler.js';
import {
  TEMPORAL_UPSCALER_DIAGNOSTIC_CAPTURE_NO_ATOMICS_WGSL,
  TEMPORAL_UPSCALER_DIAGNOSTIC_CAPTURE_WGSL,
} from '../../temporal-upscaler-source.js';
import type {
  KernelGraphBufferHandle,
  KernelGraphTextureHandle,
  KernelGraphTextureRef,
  KernelOwnedAssetApi,
  KernelRenderFeatureStage,
  KernelRenderGraphBuilderLike,
} from '../kernel-interfaces.js';
import {
  type BindingSetId,
  type BufferId,
  type KernelError,
  ok,
  type Result,
  type SamplerId,
  type ShaderProgramId,
  TEXTURE_FORMAT_RGBA16_FLOAT,
  type TextureId,
} from '../kernel-primitives.js';
import { resolveRenderScaledExtent } from '../math.js';
import type { KernelStandardPipelineFrame } from '../types.js';
import {
  computeTemporalUpscalerPrevAtomicBufferBytes,
  computeTemporalUpscalerReprojectionFieldBytes,
} from './temporal-upscaler-atomic-buffers.js';
import {
  TEMPORAL_UPSCALER_HISTORY_PEER_BYTES_PER_PIXEL,
  TEMPORAL_UPSCALER_INPUT_BYTES_PER_PIXEL,
  TEMPORAL_UPSCALER_MOIRE_INPUT_BYTES_PER_PIXEL,
  TEMPORAL_UPSCALER_MOIRE_PEER_BYTES_PER_PIXEL,
} from './temporal-upscaler-graph-targets.js';
import {
  clampTemporalUpscalerMaxHistorySamples,
  computePersistentBytesForScale,
  computeTemporalUpscalerHistoryUpdateQuota,
  resolveTemporalUpscalerEffectiveHistoryScale,
  resolveTemporalUpscalerPresetDefaults,
  type TemporalUpscalerComputedHistoryUpdateQuota,
  type TemporalUpscalerHistoryScaleDowngradeReason,
  type TemporalUpscalerHistoryUpdateQuality,
  type TemporalUpscalerQualityPreset,
  type TemporalUpscalerRejectionAntiAliasingQuality,
} from './temporal-upscaler-history-quota.js';

const DIAG_TEX_USAGE = 0x01 | 0x04 | 0x08; // COPY_SRC | TEXTURE_BINDING | STORAGE_BINDING
const DIAG_BUF_USAGE = 0x08 | 0x40; // COPY_DST | UNIFORM

export interface TemporalUpscalerDiagnosticRegion {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface TemporalUpscalerDiagnosticCaptureConfig {
  readonly region: TemporalUpscalerDiagnosticRegion;
  readonly maxFrames: number;
  readonly maxBytes: number;
  readonly baseTicketId?: number | undefined;
  /** When true, strips temporal history (`historyValid = 0`) to verify missing-history attribution without fabrication. */
  readonly stripHistory?: boolean | undefined;
}

export interface TemporalUpscalerDiagnosticFrameTicket {
  readonly ticketId: number;
  readonly captureIndex: number;
  readonly temporalUpscalerFrameIndex: number;
  readonly region: TemporalUpscalerDiagnosticRegion;
  readonly atlasWidth: number;
  readonly atlasHeight: number;
  readonly physicalAtlasWidth?: number;
  readonly physicalAtlasHeight?: number;
  readonly inputWidth: number;
  readonly inputHeight: number;
  readonly outputWidth: number;
  readonly outputHeight: number;
  readonly historyWidth: number;
  readonly historyHeight: number;
  readonly historyValid: boolean;
  readonly stripHistory: boolean;
  readonly byteLength: number;
}

export interface TemporalUpscalerDiagnosticCaptureStatus {
  readonly armed: boolean;
  readonly activePassInstalled: boolean;
  readonly stripHistory: boolean;
  readonly capturedFrames: number;
  readonly effectiveMaxFrames: number;
  readonly maxBytes: number;
  readonly allocatedBytes: number;
  readonly recycledBytes: number;
  readonly tickets: readonly TemporalUpscalerDiagnosticFrameTicket[];
}

export type TemporalUpscalerDiagnosticFieldStatus = 'measured' | 'derived' | 'missing';

export interface TemporalUpscalerDiagnosticFieldSource {
  readonly passLabel: string;
  readonly textureLabel: string;
  readonly binding: number;
  readonly channels: string;
}

export interface TemporalUpscalerDiagnosticAttributedValue<T> {
  readonly status: TemporalUpscalerDiagnosticFieldStatus;
  readonly value: T | null;
  readonly source: TemporalUpscalerDiagnosticFieldSource | null;
  readonly note?: string | undefined;
}

export interface DecodedTemporalUpscalerDiagnosticPixel {
  readonly outputXY: readonly [number, number];
  readonly historyValid: boolean;
  readonly historySampleValid: boolean;
  readonly disoccluded: boolean;
  readonly resurrected: boolean;
  readonly motionPixels: readonly [number, number];
  readonly previousPixel: readonly [number, number];
  readonly prevValidity: number;
  readonly newValidity: number;
  readonly rejectionLfr: number;
  readonly reactive: number;
  readonly disableClamp: number;
  readonly currentFilteredColor: TemporalUpscalerDiagnosticAttributedValue<
    readonly [number, number, number]
  >;
  readonly rawHistoryColor: TemporalUpscalerDiagnosticAttributedValue<
    readonly [number, number, number]
  >;
  readonly clampedHistoryColor: TemporalUpscalerDiagnosticAttributedValue<
    readonly [number, number, number]
  >;
  readonly currentBlendWeight: TemporalUpscalerDiagnosticAttributedValue<number>;
  readonly historyBlendWeight: TemporalUpscalerDiagnosticAttributedValue<number>;
  readonly finalOutputColor: TemporalUpscalerDiagnosticAttributedValue<
    readonly [number, number, number]
  >;
}

export interface DecodedTemporalUpscalerDiagnosticAtlas {
  readonly ticket: TemporalUpscalerDiagnosticFrameTicket;
  readonly pixels: readonly DecodedTemporalUpscalerDiagnosticPixel[];
  at(outputX: number, outputY: number): DecodedTemporalUpscalerDiagnosticPixel | undefined;
}

export type TemporalUpscalerHistoryColorFormatPolicy =
  | 'alpha-requires-rgba16float'
  | 'webgpu-compute-storage-write-rgba16float'
  | 'no-alpha-rg11b10ufloat'
  | 'raster-rgba16float';

export interface ResolvedTemporalUpscalerHistoryColorFormat {
  readonly requestedFormat: GPUTextureFormat;
  readonly effectiveFormat: GPUTextureFormat;
  readonly bytesPerPixel: 4 | 8;
  readonly supportsAlpha: boolean;
  readonly policy: TemporalUpscalerHistoryColorFormatPolicy;
  readonly fallbackApplied: boolean;
  readonly fallbackReason: string | null;
}

/**
 * Resolves the reachable TemporalUpscaler history color texture format before allocation:
 * - Alpha preservation (`supportsAlpha: true`) unconditionally requires `rgba16float`.
 * - Compute lane (`useCompute: true`) binds `texture_storage_2d<rgba16float, write>` in
 *   `temporal-upscaler-reconstruct{,-lean}.wgsl` and `temporal-upscaler-resolve.wgsl`, so `rg11b10ufloat` is not reachable
 *   on compute storage writes and falls back to `rgba16float` before allocation.
 * - Raster MRT lane (`useCompute: false`) can use `rg11b10ufloat` only when alpha is not required
 *   and `rg11b10ufloatRenderable` is available; otherwise it falls back to `rgba16float`.
 */
export function resolveEffectiveTemporalUpscalerHistoryColorFormat(params: {
  readonly requestedHdrFormat: GPUTextureFormat | undefined;
  readonly useCompute: boolean;
  readonly supportsAlpha?: boolean | undefined;
  readonly rg11b10ufloatRenderable?: boolean | undefined;
}): ResolvedTemporalUpscalerHistoryColorFormat {
  const requestedFormat: GPUTextureFormat = params.requestedHdrFormat ?? 'rgba16float';
  const supportsAlpha = params.supportsAlpha === true;
  if (supportsAlpha) {
    const fallbackApplied = requestedFormat !== 'rgba16float';
    return {
      requestedFormat,
      effectiveFormat: 'rgba16float',
      bytesPerPixel: 8,
      supportsAlpha: true,
      policy: 'alpha-requires-rgba16float',
      fallbackApplied,
      fallbackReason: fallbackApplied
        ? `requested ${requestedFormat} fell back to rgba16float because supportsAlpha=true`
        : null,
    };
  }
  if (params.useCompute) {
    const fallbackApplied = requestedFormat !== 'rgba16float';
    return {
      requestedFormat,
      effectiveFormat: 'rgba16float',
      bytesPerPixel: 8,
      supportsAlpha: false,
      policy: 'webgpu-compute-storage-write-rgba16float',
      fallbackApplied,
      fallbackReason: fallbackApplied
        ? `requested ${requestedFormat} fell back to rgba16float because compute shaders bind texture_storage_2d<rgba16float, write>`
        : null,
    };
  }
  if (requestedFormat === 'rg11b10ufloat') {
    if (params.rg11b10ufloatRenderable === false) {
      return {
        requestedFormat,
        effectiveFormat: 'rgba16float',
        bytesPerPixel: 8,
        supportsAlpha: false,
        policy: 'raster-rgba16float',
        fallbackApplied: true,
        fallbackReason:
          'requested rg11b10ufloat fell back to rgba16float because rg11b10ufloatRenderable=false',
      };
    }
    return {
      requestedFormat,
      effectiveFormat: 'rg11b10ufloat',
      bytesPerPixel: 4,
      supportsAlpha: false,
      policy: 'no-alpha-rg11b10ufloat',
      fallbackApplied: false,
      fallbackReason: null,
    };
  }
  return {
    requestedFormat,
    effectiveFormat: 'rgba16float',
    bytesPerPixel: 8,
    supportsAlpha: false,
    policy: 'raster-rgba16float',
    fallbackApplied: requestedFormat !== 'rgba16float',
    fallbackReason:
      requestedFormat !== 'rgba16float'
        ? `requested ${requestedFormat} normalized to rgba16float on raster lane`
        : null,
  };
}

export interface TemporalUpscalerResidentTextureLifecycleInspection {
  readonly effectivePath: 'compute' | 'raster';
  readonly requestedHistoryColorFormat: GPUTextureFormat;
  readonly effectiveHistoryColorFormat: GPUTextureFormat;
  readonly historyColorFormatPolicy: TemporalUpscalerHistoryColorFormatPolicy;
  readonly formatFallbackApplied: boolean;
  readonly formatFallbackReason: string | null;
  readonly committedHistoryTextures: number;
  readonly stagedHistoryTextures: number;
  readonly committedResurrectionTextures: number;
  readonly stagedResurrectionTextures: number;
  readonly totalPoolAllocatedTextures: number;
  readonly committedHistoryBytes: number;
  readonly stagedHistoryBytes: number;
  readonly committedResurrectionBytes: number;
  readonly stagedResurrectionBytes: number;
  readonly atomicPrevBufferBytes: number;
  readonly reprojectionFieldBytes: number;
  readonly diagnosticAllocatedBytes: number;
  readonly transientAliasingIncluded: false;
  readonly driverResidencyMeasurable: false;
}

export interface TemporalUpscalerHistoryBudgetInput {
  readonly outputWidth: number;
  readonly outputHeight: number;
  readonly renderScale: number;
  readonly fixedSceneScale?: boolean | undefined;
  readonly historyScale: 1 | 2;
  readonly useCompute: boolean;
  readonly hdrFormat: GPUTextureFormat;
  readonly supportsAlpha?: boolean | undefined;
  readonly rg11b10ufloatRenderable?: boolean | undefined;
  readonly leanTemporal: boolean;
  readonly hasTranslucentResponse: boolean;
  readonly resurrection: boolean;
  readonly flickering?: boolean | undefined;
  readonly thinGeometryActive?: boolean | undefined;
  readonly spatialActive?: boolean | undefined;
  readonly emitHalfOutput?: boolean | undefined;
  readonly diagnosticAllocatedBytes: number;
  readonly maxTextureDimension2D?: number | undefined;
  readonly maxHistoryPersistentBytes?: number | undefined;
  readonly maxSingleResourceBytes?: number | undefined;
  readonly historySamples?: number | undefined;
}

export interface TemporalUpscalerHistoryBudgetInspection {
  readonly accountingScope: 'descriptor-budget-projection';
  readonly driverResidencyMeasurable: false;
  readonly transientAliasingMode: 'unaliased-upper-bound';
  readonly hasExplicitPreviousBytes: boolean;
  readonly requestedHistoryScale: 1 | 2;
  /** Effective allocated history scale after pre-allocation dimension/budget checks. */
  readonly historyScale: 1 | 2;
  /** Actual history width divided by output width (r = actualHistoryWidth / outputWidth). */
  readonly effectiveHistoryRatio: number;
  readonly downgraded: boolean;
  readonly downgradeReason: TemporalUpscalerHistoryScaleDowngradeReason;
  readonly quota: TemporalUpscalerComputedHistoryUpdateQuota;
  readonly renderScale: number;
  readonly inputExtent: { readonly width: number; readonly height: number };
  readonly outputExtent: { readonly width: number; readonly height: number };
  readonly historyExtent: { readonly width: number; readonly height: number };
  readonly historyPixelMultiplier: 1 | 4;
  readonly requestedHistoryColorFormat: GPUTextureFormat;
  readonly historyColorFormat: GPUTextureFormat;
  readonly formatFallbackApplied: boolean;
  readonly formatFallbackReason: string | null;
  readonly supportsAlpha: boolean;
  readonly historyColorBytesPerPixel: 4 | 8;
  readonly historyColorFormatPolicy: TemporalUpscalerHistoryColorFormatPolicy;
  readonly prevAtomicBufferBytes: number;
  readonly reprojectionFieldBytes: number;
  readonly colorHistoryBytes: number;
  readonly stabilityHistoryBytes: number;
  readonly dilatedHistoryBytes: number;
  readonly guideHistoryBytes: number;
  readonly moireHistoryBytes: number;
  readonly coverageHistoryBytes: number;
  readonly translucentResponseHistoryBytes: number;
  readonly resurrectionColorBytes: number;
  readonly resurrectionMetadataBytes: number;
  readonly resurrectionGuideBytes: number;
  readonly totalPersistentBytes: number;
  readonly transientGraphBytes: number;
  readonly cpuSequentialResizePeakBytes: number;
  readonly gpuInFlightResizeCoexistencePeakBytes: number;
  readonly diagnosticAllocatedBytes: number;
}

export function computeTemporalUpscalerHistoryBudget(
  input: TemporalUpscalerHistoryBudgetInput,
  previousPersistentBytes = 0,
): TemporalUpscalerHistoryBudgetInspection {
  const outW = Math.max(1, input.outputWidth | 0);
  const outH = Math.max(1, input.outputHeight | 0);
  const scale = input.fixedSceneScale
    ? input.renderScale
    : Math.max(0.5, Math.min(1.0, input.renderScale));
  const inExt = resolveRenderScaledExtent(outW, outH, scale, input.fixedSceneScale);
  const resolvedFmt = resolveEffectiveTemporalUpscalerHistoryColorFormat({
    requestedHdrFormat: input.hdrFormat,
    useCompute: input.useCompute,
    supportsAlpha: input.supportsAlpha,
    rg11b10ufloatRenderable: input.rg11b10ufloatRenderable,
  });
  const hdrBpp = resolvedFmt.bytesPerPixel;
  const resolved = resolveTemporalUpscalerEffectiveHistoryScale({
    outputWidth: outW,
    outputHeight: outH,
    inputWidth: inExt.width,
    inputHeight: inExt.height,
    requestedHistoryScale: input.historyScale,
    hdrBpp,
    leanTemporal: input.leanTemporal,
    hasTranslucentResponse: input.hasTranslucentResponse,
    resurrection: input.resurrection,
    flickering: input.flickering,
    thinGeometryActive: input.thinGeometryActive,
    maxTextureDimension2D: input.maxTextureDimension2D,
    maxHistoryPersistentBytes: input.maxHistoryPersistentBytes,
    maxSingleResourceBytes: input.maxSingleResourceBytes,
  });
  const effScale = resolved.effectiveHistoryScale;
  const bytes = computePersistentBytesForScale({
    outW,
    outH,
    inW: inExt.width,
    inH: inExt.height,
    scale: effScale,
    hdrBpp,
    leanTemporal: input.leanTemporal,
    hasTranslucentResponse: input.hasTranslucentResponse,
    resurrection: input.resurrection,
    flickering: input.flickering,
    thinGeometryActive: input.thinGeometryActive,
  });
  const inPx = inExt.width * inExt.height;
  const outPx = outW * outH;
  const covHistBytes = bytes.coverageHistoryBytes;
  const totalPersistentWithCov = bytes.totalPersistentBytes;
  // Sum descriptors before graph aliasing, including opaque luma and the optional half output.
  const inputBytesPerPixel =
    TEMPORAL_UPSCALER_INPUT_BYTES_PER_PIXEL +
    (input.flickering === false ? 0 : 4 + TEMPORAL_UPSCALER_MOIRE_INPUT_BYTES_PER_PIXEL) +
    (input.spatialActive === false ? 0 : 4) +
    (input.leanTemporal ? 0 : 8) +
    (input.thinGeometryActive === true ? 16 : 0);
  const transientGraphBytes =
    inPx * inputBytesPerPixel +
    (input.useCompute ? inPx : outPx) *
      (TEMPORAL_UPSCALER_HISTORY_PEER_BYTES_PER_PIXEL +
        (input.flickering === false ? 0 : TEMPORAL_UPSCALER_MOIRE_PEER_BYTES_PER_PIXEL)) +
    (effScale === 2 ? outPx * hdrBpp : 0) +
    (input.useCompute && input.emitHalfOutput
      ? Math.round(outW / 2) * Math.round(outH / 2) * hdrBpp
      : 0);
  const hasExplicitPreviousBytes = previousPersistentBytes > 0;
  const prevBytes = hasExplicitPreviousBytes ? previousPersistentBytes : totalPersistentWithCov;
  const quota = computeTemporalUpscalerHistoryUpdateQuota(bytes.histW, outW, input.historySamples);
  const prevAtomicBufferBytes = input.useCompute
    ? computeTemporalUpscalerPrevAtomicBufferBytes(inExt.width, inExt.height)
    : 0;
  const reprojectionFieldBytes = input.useCompute
    ? computeTemporalUpscalerReprojectionFieldBytes(inExt.width, inExt.height)
    : 0;
  return {
    accountingScope: 'descriptor-budget-projection',
    driverResidencyMeasurable: false,
    transientAliasingMode: 'unaliased-upper-bound',
    hasExplicitPreviousBytes,
    requestedHistoryScale: input.historyScale,
    historyScale: effScale,
    effectiveHistoryRatio: resolved.effectiveHistoryRatio,
    downgraded: resolved.downgraded,
    downgradeReason: resolved.downgradeReason,
    quota,
    renderScale: scale,
    inputExtent: inExt,
    outputExtent: { width: outW, height: outH },
    historyExtent: { width: bytes.histW, height: bytes.histH },
    historyPixelMultiplier: effScale === 2 ? 4 : 1,
    requestedHistoryColorFormat: resolvedFmt.requestedFormat,
    historyColorFormat: resolvedFmt.effectiveFormat,
    formatFallbackApplied: resolvedFmt.fallbackApplied,
    formatFallbackReason: resolvedFmt.fallbackReason,
    supportsAlpha: resolvedFmt.supportsAlpha,
    historyColorBytesPerPixel: resolvedFmt.bytesPerPixel,
    historyColorFormatPolicy: resolvedFmt.policy,
    prevAtomicBufferBytes,
    reprojectionFieldBytes,
    colorHistoryBytes: bytes.colorHistoryBytes,
    stabilityHistoryBytes: bytes.stabilityHistoryBytes,
    dilatedHistoryBytes: bytes.dilatedHistoryBytes,
    guideHistoryBytes: bytes.guideHistoryBytes,
    moireHistoryBytes: bytes.moireHistoryBytes,
    coverageHistoryBytes: covHistBytes,
    translucentResponseHistoryBytes: bytes.translucentResponseHistoryBytes,
    resurrectionColorBytes: bytes.resurrectionColorBytes,
    resurrectionMetadataBytes: bytes.resurrectionMetadataBytes,
    resurrectionGuideBytes: bytes.resurrectionGuideBytes,
    totalPersistentBytes: totalPersistentWithCov,
    transientGraphBytes,
    cpuSequentialResizePeakBytes: Math.max(prevBytes, totalPersistentWithCov),
    gpuInFlightResizeCoexistencePeakBytes: prevBytes + totalPersistentWithCov,
    diagnosticAllocatedBytes: input.diagnosticAllocatedBytes,
  };
}

function f16ToF32(bits: number): number {
  const sign = (bits & 0x8000) !== 0 ? -1 : 1;
  const exp = (bits >> 10) & 0x1f;
  const frac = bits & 0x03ff;
  if (exp === 0) {
    return frac === 0 ? 0 : sign * 2 ** -14 * (frac / 1024);
  }
  if (exp === 0x1f) {
    return frac === 0 ? sign * Number.POSITIVE_INFINITY : Number.NaN;
  }
  return sign * 2 ** (exp - 15) * (1 + frac / 1024);
}

export function decodeTemporalUpscalerDiagnosticAtlas(
  rawBytes: Uint8Array,
  ticket: TemporalUpscalerDiagnosticFrameTicket,
): DecodedTemporalUpscalerDiagnosticAtlas {
  const { region, atlasWidth, atlasHeight } = ticket;
  const physW = ticket.physicalAtlasWidth ?? atlasWidth;
  const physH = ticket.physicalAtlasHeight ?? atlasHeight;
  const rowBytes =
    physH > 0 && rawBytes.byteLength >= physW * 8 * physH
      ? Math.floor(rawBytes.byteLength / physH)
      : physW * 8;
  const view = new DataView(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);
  const readVec4 = (tx: number, ty: number): readonly [number, number, number, number] => {
    const off = ty * rowBytes + tx * 8;
    if (off + 8 > rawBytes.byteLength) return [0, 0, 0, 0];
    return [
      f16ToF32(view.getUint16(off + 0, true)),
      f16ToF32(view.getUint16(off + 2, true)),
      f16ToF32(view.getUint16(off + 4, true)),
      f16ToF32(view.getUint16(off + 6, true)),
    ];
  };

  const atlasSource = (col: number, channels: string): TemporalUpscalerDiagnosticFieldSource => ({
    passLabel: 'temporal-upscaler-diagnostic-capture',
    textureLabel: 'temporal-upscaler-diagnostic-atlas',
    binding: 16,
    channels: `${channels}@col${col}`,
  });
  const finalSource: TemporalUpscalerDiagnosticFieldSource = {
    passLabel: 'temporal-upscaler-reconstruct',
    textureLabel: 'kernel.temporalUpscaler.hist-color-write',
    binding: 14,
    channels: 'rgb',
  };

  const pixels: DecodedTemporalUpscalerDiagnosticPixel[] = [];
  for (let ly = 0; ly < region.height; ly++) {
    for (let lx = 0; lx < region.width; lx++) {
      const baseX = lx * 6;
      const c0 = readVec4(baseX + 0, ly);
      const c1 = readVec4(baseX + 1, ly);
      const c2 = readVec4(baseX + 2, ly);
      const c3 = readVec4(baseX + 3, ly);
      const c4 = readVec4(baseX + 4, ly);
      const c5 = readVec4(baseX + 5, ly);
      const flags = Math.round(c5[3]);
      const historySampleValid = (flags & 1) !== 0;
      const disoccluded = (flags & 2) !== 0;
      const resurrected = (flags & 4) !== 0;
      const historyValid = (flags & 8) !== 0 && !ticket.stripHistory;
      const outX = region.x + lx;
      const outY = region.y + ly;

      const missingReason = !historyValid
        ? 'Temporal history missing or stripped (historyValid=0); attribution limited without zero-filling'
        : 'History tap skipped due to parallax disocclusion or zero history weight';

      pixels.push({
        outputXY: [outX, outY],
        historyValid,
        historySampleValid: historyValid && historySampleValid,
        disoccluded,
        resurrected,
        motionPixels: [c4[0], c4[1]],
        previousPixel: [outX + 0.5 + c4[2], outY + 0.5 + c4[3]],
        prevValidity: c5[0],
        newValidity: c3[3],
        rejectionLfr: c5[1],
        reactive: c5[2],
        disableClamp: c2[3],
        currentFilteredColor: {
          status: 'measured',
          value: [c0[0], c0[1], c0[2]],
          source: atlasSource(0, 'rgb'),
        },
        rawHistoryColor:
          historyValid && historySampleValid
            ? { status: 'measured', value: [c1[0], c1[1], c1[2]], source: atlasSource(1, 'rgb') }
            : { status: 'missing', value: null, source: null, note: missingReason },
        clampedHistoryColor:
          historyValid && historySampleValid
            ? { status: 'measured', value: [c2[0], c2[1], c2[2]], source: atlasSource(2, 'rgb') }
            : { status: 'missing', value: null, source: null, note: missingReason },
        currentBlendWeight: !historyValid
          ? { status: 'missing', value: null, source: null, note: missingReason }
          : historySampleValid
            ? { status: 'measured', value: c0[3], source: atlasSource(0, 'a') }
            : {
                status: 'derived',
                value: 1,
                source: null,
                note: 'Current filtered frame contributes full output because history tap was skipped by disocclusion',
              },
        historyBlendWeight:
          historyValid && historySampleValid
            ? { status: 'measured', value: c1[3], source: atlasSource(1, 'a') }
            : { status: 'missing', value: null, source: null, note: missingReason },
        finalOutputColor: {
          status: 'measured',
          value: [c3[0], c3[1], c3[2]],
          source: finalSource,
        },
      });
    }
  }

  return {
    ticket,
    pixels,
    at(outputX: number, outputY: number) {
      const lx = outputX - region.x;
      const ly = outputY - region.y;
      if (lx < 0 || ly < 0 || lx >= region.width || ly >= region.height) return undefined;
      return pixels[ly * region.width + lx];
    },
  };
}

export class TemporalUpscalerDiagnosticCaptureController {
  private readonly assets: KernelOwnedAssetApi;
  private readonly featureName: string;
  private readonly useCompute: boolean;
  private config: TemporalUpscalerDiagnosticCaptureConfig | undefined;
  private passInstalled = false;
  private effectiveMaxFrames = 0;
  private nextTicketId = 940_000;
  private activeFrameTicket = 0;
  private activeFrameArmed = false;
  private activeDispatchW = 0;
  private activeDispatchH = 0;
  private shaderId: ShaderProgramId | undefined;
  private noAtomicsShaderId: ShaderProgramId | undefined;
  private activeUseRfStorage = false;
  private diagTexId: TextureId | undefined;
  private diagTexW = 0;
  private diagTexH = 0;
  private diagParamsBuf: BufferId | undefined;
  private allocatedBytes = 0;
  private recycledBytes = 0;
  private readonly tickets: TemporalUpscalerDiagnosticFrameTicket[] = [];
  private readonly diagParamsU32 = new Uint32Array(4);

  constructor(assets: KernelOwnedAssetApi, featureName: string, useCompute: boolean) {
    this.assets = assets;
    this.featureName = featureName;
    this.useCompute = useCompute;
  }

  isArmed(): boolean {
    return this.useCompute && this.config !== undefined && this.effectiveMaxFrames > 0;
  }

  shouldStripHistory(): boolean {
    return this.isArmed() && this.config?.stripHistory === true;
  }

  arm(config: TemporalUpscalerDiagnosticCaptureConfig): boolean {
    const wasInstalled = this.passInstalled;
    this.releaseGpuResources();
    this.tickets.length = 0;
    const rx = Math.max(0, config.region.x | 0);
    const ry = Math.max(0, config.region.y | 0);
    const rw = Math.max(1, config.region.width | 0);
    const rh = Math.max(1, config.region.height | 0);
    const frameBytes = rw * 6 * rh * 8;
    const maxBytes = Math.max(frameBytes, config.maxBytes | 0);
    const maxFrames = Math.max(
      0,
      Math.min(config.maxFrames | 0, Math.floor(maxBytes / frameBytes)),
    );
    this.config = {
      region: { x: rx, y: ry, width: rw, height: rh },
      maxFrames: config.maxFrames,
      maxBytes,
      baseTicketId: config.baseTicketId,
      stripHistory: config.stripHistory === true,
    };
    this.effectiveMaxFrames = this.useCompute ? maxFrames : 0;
    this.nextTicketId = config.baseTicketId ?? 940_000;
    this.activeFrameArmed = false;
    return wasInstalled || this.isArmed();
  }

  clear(): boolean {
    const hadInstalled = this.passInstalled || this.config !== undefined;
    this.config = undefined;
    this.effectiveMaxFrames = 0;
    this.activeFrameArmed = false;
    this.tickets.length = 0;
    this.releaseGpuResources();
    return hadInstalled;
  }

  recycleGpuResources(): number {
    this.effectiveMaxFrames = 0;
    this.activeFrameArmed = false;
    return this.releaseGpuResources();
  }

  getAllocatedBytes(): number {
    return this.allocatedBytes;
  }

  getStatus(): TemporalUpscalerDiagnosticCaptureStatus {
    return {
      armed: this.isArmed(),
      activePassInstalled: this.passInstalled,
      stripHistory: this.config?.stripHistory === true,
      capturedFrames: this.tickets.length,
      effectiveMaxFrames: this.effectiveMaxFrames,
      maxBytes: this.config?.maxBytes ?? 0,
      allocatedBytes: this.allocatedBytes,
      recycledBytes: this.recycledBytes,
      tickets: [...this.tickets],
    };
  }

  markGraphRebuilt(): void {
    this.passInstalled = false;
  }

  installPasses(
    builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
    inputs: {
      readonly reads: readonly KernelGraphTextureRef[];
      readonly finalColor: KernelGraphTextureHandle;
      readonly linearSampler: SamplerId;
      readonly getParamsBuf: () => BufferId;
      readonly reprojectionFieldHandle?: KernelGraphBufferHandle | undefined;
      readonly getReprojectionFieldBuf?: (() => BufferId) | undefined;
      readonly isReprojectionFieldActive?: (() => boolean) | undefined;
      readonly canBindStorageBuffers?: boolean | undefined;
      readonly getFrameState: (frame: KernelStandardPipelineFrame) => {
        readonly inW: number;
        readonly inH: number;
        readonly outW: number;
        readonly outH: number;
        readonly histW: number;
        readonly histH: number;
        readonly temporalUpscalerFrameIndex: number;
        readonly historyValid: boolean;
      };
    },
  ): Result<void, KernelError> {
    if (!this.isArmed()) {
      this.passInstalled = false;
      return ok(undefined);
    }
    const allowStorage = inputs.canBindStorageBuffers !== false;
    const shaderRes = this.ensureShaders(allowStorage);
    if (!shaderRes.ok) return shaderRes;

    const diagTexHandleRes = builder.importTexture(
      `${this.featureName}.diagnostic-atlas`,
      { format: 'rgba16float' },
      () => this.ensureAtlasTexture(),
    );
    if (!diagTexHandleRes.ok) return diagTexHandleRes;
    const diagTexHandle = diagTexHandleRes.value;

    const diagBufHandleRes = builder.importBuffer(`${this.featureName}.diagnostic-params`, () =>
      this.ensureParamsBuffer(),
    );
    if (!diagBufHandleRes.ok) return diagBufHandleRes;
    const diagBufHandle = diagBufHandleRes.value;

    let bg: BindingSetId = 0 as BindingSetId;
    const computeRes = builder.addComputePass('temporal-upscaler-diagnostic-capture', {
      textureReads: [...inputs.reads, inputs.finalColor],
      textureWrites: [diagTexHandle],
      bufferReads:
        inputs.reprojectionFieldHandle !== undefined
          ? [diagBufHandle, inputs.reprojectionFieldHandle]
          : [diagBufHandle],
      when: () => this.canCaptureNextFrame(),
      prepare: (frame, res) => {
        const cfg = this.config;
        if (cfg === undefined || !this.canCaptureNextFrame()) {
          this.activeFrameArmed = false;
          return;
        }
        const st = inputs.getFrameState(frame);
        const rx = Math.min(cfg.region.x, Math.max(0, st.histW - 1));
        const ry = Math.min(cfg.region.y, Math.max(0, st.histH - 1));
        const rw = Math.max(1, Math.min(cfg.region.width, st.histW - rx));
        const rh = Math.max(1, Math.min(cfg.region.height, st.histH - ry));
        this.diagParamsU32[0] = rx >>> 0;
        this.diagParamsU32[1] = ry >>> 0;
        this.diagParamsU32[2] = rw >>> 0;
        this.diagParamsU32[3] = rh >>> 0;
        this.activeDispatchW = rw;
        this.activeDispatchH = rh;
        this.ensureAtlasTexture();
        const pBuf = this.ensureParamsBuffer();
        this.assets.writeBuffer(
          pBuf,
          0,
          new Uint8Array(
            this.diagParamsU32.buffer,
            this.diagParamsU32.byteOffset,
            this.diagParamsU32.byteLength,
          ),
        );
        const b = res.beginBindingSet();
        for (let i = 0; i < inputs.reads.length; i++) {
          const ref = inputs.reads[i];
          if (ref !== undefined) res.bindTexture(b, i, ref);
        }
        b.bindSampler(12, inputs.linearSampler);
        b.bindBuffer(13, inputs.getParamsBuf());
        res.bindTexture(b, 14, inputs.finalColor);
        b.bindBuffer(15, pBuf);
        res.bindTexture(b, 16, diagTexHandle);
        const rfBuf =
          allowStorage && inputs.isReprojectionFieldActive?.() === true
            ? (inputs.getReprojectionFieldBuf?.() ?? (0 as BufferId))
            : (0 as BufferId);
        this.activeUseRfStorage = rfBuf !== (0 as BufferId) && this.shaderId !== undefined;
        if (this.activeUseRfStorage) {
          b.bindBuffer(20, rfBuf);
        }
        bg = b.finish();

        const ticketId = this.nextTicketId++;
        this.activeFrameTicket = ticketId;
        this.activeFrameArmed = true;
        this.tickets.push({
          ticketId,
          captureIndex: this.tickets.length,
          temporalUpscalerFrameIndex: st.temporalUpscalerFrameIndex,
          region: { x: rx, y: ry, width: rw, height: rh },
          atlasWidth: rw * 6,
          atlasHeight: rh,
          physicalAtlasWidth: Math.max(rw * 6, this.diagTexW),
          physicalAtlasHeight: Math.max(rh, this.diagTexH),
          inputWidth: st.inW,
          inputHeight: st.inH,
          outputWidth: st.outW,
          outputHeight: st.outH,
          historyWidth: st.histW,
          historyHeight: st.histH,
          historyValid: st.historyValid,
          stripHistory: cfg.stripHistory === true,
          byteLength: rw * 6 * rh * 8,
        });
      },
      encode: (pass) => {
        const liveShader = this.activeUseRfStorage
          ? this.shaderId
          : (this.noAtomicsShaderId ?? this.shaderId);
        if (!this.activeFrameArmed || this.config === undefined || liveShader === undefined) return;
        pass.dispatch(
          liveShader,
          bg,
          0,
          0,
          Math.ceil(Math.max(1, this.activeDispatchW) / 8),
          Math.ceil(Math.max(1, this.activeDispatchH) / 8),
          1,
        );
      },
    });
    if (!computeRes.ok) return computeRes;

    const rbRes = builder.addReadbackPass('temporal-upscaler-diagnostic-readback', {
      source: diagTexHandle,
      ticketId: () => this.activeFrameTicket,
      when: () => this.activeFrameArmed,
    });
    if (!rbRes.ok) return rbRes;
    this.passInstalled = true;
    return ok(undefined);
  }

  private canCaptureNextFrame(): boolean {
    return this.isArmed() && this.tickets.length < this.effectiveMaxFrames;
  }

  private ensureShaders(allowStorage: boolean): Result<ShaderProgramId, KernelError> {
    if (this.noAtomicsShaderId === undefined) {
      const noAtRes = this.assets.registerShaderProgram({
        code: TEMPORAL_UPSCALER_DIAGNOSTIC_CAPTURE_NO_ATOMICS_WGSL,
        computeEntryPoint: 'temporal_upscaler_diagnostic_capture',
        layoutFamilyId: 0,
        bindGroupLayouts: [
          deriveGroup0LayoutFromWgsl(TEMPORAL_UPSCALER_DIAGNOSTIC_CAPTURE_NO_ATOMICS_WGSL),
        ],
        label: `${this.featureName}.diagnosticCaptureNoAtomics`,
      });
      if (!noAtRes.ok) return noAtRes;
      this.noAtomicsShaderId = noAtRes.value;
    }
    if (!allowStorage) {
      return ok(this.noAtomicsShaderId);
    }
    if (this.shaderId !== undefined) return ok(this.shaderId);
    const res = this.assets.registerShaderProgram({
      code: TEMPORAL_UPSCALER_DIAGNOSTIC_CAPTURE_WGSL,
      computeEntryPoint: 'temporal_upscaler_diagnostic_capture',
      layoutFamilyId: 0,
      bindGroupLayouts: [deriveGroup0LayoutFromWgsl(TEMPORAL_UPSCALER_DIAGNOSTIC_CAPTURE_WGSL)],
      label: `${this.featureName}.diagnosticCapture`,
    });
    if (res.ok) this.shaderId = res.value;
    return res;
  }

  private ensureAtlasTexture(): TextureId {
    const rw = Math.max(1, this.config?.region.width ?? 1);
    const rh = Math.max(1, this.config?.region.height ?? 1);
    const aw = rw * 6;
    const ah = rh;
    if (this.diagTexId !== undefined && this.diagTexW === aw && this.diagTexH === ah) {
      return this.diagTexId;
    }
    if (this.diagTexId !== undefined) {
      const oldBytes = this.diagTexW * this.diagTexH * 8;
      this.assets.destroyTexture(this.diagTexId);
      this.allocatedBytes = Math.max(0, this.allocatedBytes - oldBytes);
      this.recycledBytes += oldBytes;
      this.diagTexId = undefined;
    }
    const bytes = aw * ah * 8;
    const res = this.assets.createTexture(
      {
        width: aw,
        height: ah,
        format: TEXTURE_FORMAT_RGBA16_FLOAT,
        usage: DIAG_TEX_USAGE,
        label: `${this.featureName}.diagnostic-atlas`,
      },
      new Uint8Array(bytes),
    );
    if (res.ok) {
      this.diagTexId = res.value;
      this.diagTexW = aw;
      this.diagTexH = ah;
      this.allocatedBytes += bytes;
    }
    return this.diagTexId ?? (0 as TextureId);
  }

  private ensureParamsBuffer(): BufferId {
    if (this.diagParamsBuf !== undefined) return this.diagParamsBuf;
    const res = this.assets.createBuffer(
      {
        size: 16,
        usage: DIAG_BUF_USAGE,
        label: `${this.featureName}.diagnostic-params`,
      },
      new Uint8Array(16),
    );
    if (res.ok) {
      this.diagParamsBuf = res.value;
      this.allocatedBytes += 16;
    }
    return this.diagParamsBuf ?? (0 as BufferId);
  }

  private releaseGpuResources(): number {
    let freed = 0;
    if (this.diagTexId !== undefined) {
      const b = this.diagTexW * this.diagTexH * 8;
      this.assets.destroyTexture(this.diagTexId);
      this.diagTexId = undefined;
      this.diagTexW = 0;
      this.diagTexH = 0;
      freed += b;
    }
    if (this.diagParamsBuf !== undefined) {
      this.assets.destroyBuffer(this.diagParamsBuf);
      this.diagParamsBuf = undefined;
      freed += 16;
    }
    if (this.shaderId !== undefined) {
      this.assets.destroyShaderProgram(this.shaderId);
      this.shaderId = undefined;
    }
    if (this.noAtomicsShaderId !== undefined) {
      this.assets.destroyShaderProgram(this.noAtomicsShaderId);
      this.noAtomicsShaderId = undefined;
    }
    this.allocatedBytes = 0;
    this.recycledBytes += freed;
    this.passInstalled = false;
    return freed;
  }
}

export interface TemporalUpscalerResidentLifecycleViewInput {
  readonly scopeViewKey: string;
  readonly historyKeys: readonly string[];
  readonly resurrectionSlots: readonly {
    readonly guideTex?: unknown;
    readonly colorTex?: unknown;
    readonly metadataTex?: unknown;
    readonly guideWidth: number;
    readonly guideHeight: number;
    readonly width: number;
    readonly height: number;
  }[];
  readonly stagedResurrection?:
    | {
        readonly guideWidth: number;
        readonly guideHeight: number;
        readonly width: number;
        readonly height: number;
      }
    | undefined;
}

export function buildTemporalUpscalerResidentTextureLifecycleInspection(input: {
  readonly useCompute: boolean;
  readonly resolvedColorFormat: ResolvedTemporalUpscalerHistoryColorFormat;
  readonly views: Iterable<TemporalUpscalerResidentLifecycleViewInput>;
  readonly peekEntryLifecycle: (
    key: string,
    viewKey: string,
  ) => {
    readonly committedTextures: number;
    readonly stagedTextures: number;
    readonly committedBytes: number;
    readonly stagedBytes: number;
  };
  readonly atomicActive: boolean;
  readonly prevAtomicsBytes: number;
  readonly reprojectionFieldBytes: number;
  readonly diagnosticAllocatedBytes: number;
}): TemporalUpscalerResidentTextureLifecycleInspection {
  const colorBpp = input.resolvedColorFormat.bytesPerPixel;
  let committedHistoryTextures = 0;
  let stagedHistoryTextures = 0;
  let committedHistoryBytes = 0;
  let stagedHistoryBytes = 0;
  let committedResurrectionTextures = 0;
  let stagedResurrectionTextures = 0;
  let committedResurrectionBytes = 0;
  let stagedResurrectionBytes = 0;
  for (const vs of input.views) {
    for (const k of vs.historyKeys) {
      const lc = input.peekEntryLifecycle(k, vs.scopeViewKey);
      committedHistoryTextures += lc.committedTextures;
      stagedHistoryTextures += lc.stagedTextures;
      committedHistoryBytes += lc.committedBytes;
      stagedHistoryBytes += lc.stagedBytes;
    }
    for (const slot of vs.resurrectionSlots) {
      if (slot.guideTex !== undefined) {
        committedResurrectionTextures += 1;
        committedResurrectionBytes += slot.guideWidth * slot.guideHeight * 8;
      }
      if (slot.colorTex !== undefined) {
        committedResurrectionTextures += 1;
        committedResurrectionBytes += slot.width * slot.height * colorBpp;
      }
      if (slot.metadataTex !== undefined) {
        committedResurrectionTextures += 1;
        committedResurrectionBytes += slot.width * slot.height * 4;
      }
    }
    const st = vs.stagedResurrection;
    if (st !== undefined) {
      stagedResurrectionTextures += 3;
      stagedResurrectionBytes +=
        st.guideWidth * st.guideHeight * 8 + st.width * st.height * (colorBpp + 4);
    }
  }
  return {
    effectivePath: input.useCompute ? 'compute' : 'raster',
    requestedHistoryColorFormat: input.resolvedColorFormat.requestedFormat,
    effectiveHistoryColorFormat: input.resolvedColorFormat.effectiveFormat,
    historyColorFormatPolicy: input.resolvedColorFormat.policy,
    formatFallbackApplied: input.resolvedColorFormat.fallbackApplied,
    formatFallbackReason: input.resolvedColorFormat.fallbackReason,
    committedHistoryTextures,
    stagedHistoryTextures,
    committedResurrectionTextures,
    stagedResurrectionTextures,
    totalPoolAllocatedTextures:
      committedHistoryTextures +
      stagedHistoryTextures +
      committedResurrectionTextures +
      stagedResurrectionTextures,
    committedHistoryBytes,
    stagedHistoryBytes,
    committedResurrectionBytes,
    stagedResurrectionBytes,
    atomicPrevBufferBytes: input.atomicActive ? input.prevAtomicsBytes : 0,
    reprojectionFieldBytes: input.atomicActive ? input.reprojectionFieldBytes : 0,
    diagnosticAllocatedBytes: input.diagnosticAllocatedBytes,
    transientAliasingIncluded: false,
    driverResidencyMeasurable: false,
  };
}

export interface TemporalUpscalerInitialRuntimeConfigInput {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  readonly hdrFormat?: GPUTextureFormat | undefined;
  readonly supportsAlpha?: boolean | undefined;
  readonly rg11b10ufloatRenderable?: boolean | undefined;
  readonly renderScale?: number | undefined;
  readonly historySamples?: number | undefined;
  readonly exposureHint?: number | undefined;
  readonly resurrection?: boolean | undefined;
  readonly resurrectionInterval?: number | undefined;
  readonly reprojectionField?: boolean | undefined;
  readonly flickering?: boolean | undefined;
  readonly thinGeometryDetection?: boolean | undefined;
  readonly pixelAnimationClamping?: boolean | undefined;
  readonly qualityPreset?: TemporalUpscalerQualityPreset | undefined;
  readonly historyScale?: 1 | 2 | undefined;
  readonly historyUpdateQuality?: TemporalUpscalerHistoryUpdateQuality | undefined;
  readonly rejectionAntiAliasingQuality?: TemporalUpscalerRejectionAntiAliasingQuality | undefined;
}

export function resolveTemporalUpscalerInitialRuntimeConfig(
  options: TemporalUpscalerInitialRuntimeConfigInput,
  useCompute: boolean,
  defaultResurrectionInterval: number,
) {
  const presetDefaults = resolveTemporalUpscalerPresetDefaults(options.qualityPreset);
  const high = options.qualityPreset !== 'low' && options.qualityPreset !== 'medium';
  const reqScale = options.historyScale ?? presetDefaults.historyScale;
  const resolvedColorFormat = resolveEffectiveTemporalUpscalerHistoryColorFormat({
    requestedHdrFormat: options.hdrFormat,
    useCompute,
    supportsAlpha: options.supportsAlpha,
    rg11b10ufloatRenderable: options.rg11b10ufloatRenderable,
  });
  return {
    name: options.name ?? 'kernel.temporalUpscaler',
    stage: (options.stage ?? 'before-post') as KernelRenderFeatureStage,
    hdrFormat: resolvedColorFormat.effectiveFormat,
    resolvedColorFormat,
    renderScale: Math.max(0.5, Math.min(1.0, options.renderScale ?? 1.0)),
    historySamples: clampTemporalUpscalerMaxHistorySamples(options.historySamples),
    exposureHint: Math.max(0.1, options.exposureHint ?? 1.0),
    // quality tier table, AntiAliasingQuality@0..3. Individual host options win.
    resurrection: options.resurrection ?? options.qualityPreset !== 'low',
    flickering: options.flickering ?? high,
    resurrectionInterval: Math.max(
      2,
      Math.trunc(options.resurrectionInterval ?? defaultResurrectionInterval),
    ),
    reprojectionField: options.reprojectionField ?? high,
    thinGeometry: Boolean(options.thinGeometryDetection) && useCompute,
    pixelAnimationClamp: options.pixelAnimationClamping !== false,
    historyScale: (reqScale === 2 ? 2 : 1) as 1 | 2,
    historyUpdateQuality: options.historyUpdateQuality ?? presetDefaults.historyUpdateQuality,
    rejectionAntiAliasingQuality:
      options.rejectionAntiAliasingQuality ?? presetDefaults.rejectionAntiAliasingQuality,
  };
}
