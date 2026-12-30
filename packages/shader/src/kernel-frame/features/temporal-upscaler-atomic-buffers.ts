import type { KernelOwnedAssetApi } from '../kernel-interfaces.js';
import type { BufferId } from '../kernel-primitives.js';

const GPU_BUF_COPY_SRC = 0x04;
const GPU_BUF_COPY_DST = 0x08;
const GPU_BUF_STORAGE = 0x80;

export const TEMPORAL_UPSCALER_DEFAULT_MAX_STORAGE_BUFFERS_PER_STAGE = 8;
export const TEMPORAL_UPSCALER_DEFAULT_MAX_STORAGE_BUFFER_BINDING_BYTES = 128 * 1024 * 1024;
export const TEMPORAL_UPSCALER_DEFAULT_MAX_BUFFER_BYTES = 256 * 1024 * 1024;

export interface TemporalUpscalerAtomicOcclusionCapabilityInput {
  readonly supportsCompute: boolean;
  readonly maxStorageBuffersPerShaderStage?: number | undefined;
  readonly maxStorageBufferBindingSize?: number | undefined;
  readonly maxBufferSize?: number | undefined;
  readonly requiredPrevAtomicsBytes: number;
  readonly requiredReprojectionFieldBytes: number;
}

export interface TemporalUpscalerAtomicOcclusionCapabilityResult {
  readonly supported: boolean;
  readonly fallbackReason: string | null;
}

export interface TemporalUpscalerAtomicOcclusionInspection {
  readonly active: boolean;
  readonly fallbackReason: string | null;
  readonly inputExtent: readonly [number, number];
  readonly inputViewport: readonly [number, number];
  readonly previousGuideValidRect: readonly [number, number, number, number];
  readonly prevAtomicsWords: number;
  readonly prevAtomicsBytes: number;
  readonly reprojectionFieldBytes: number;
}

export function computeTemporalUpscalerPrevAtomicBufferWords(
  inputExtentWidth: number,
  inputExtentHeight: number,
): number {
  const w = Math.max(1, Math.trunc(inputExtentWidth));
  const h = Math.max(1, Math.trunc(inputExtentHeight));
  const tilesX = Math.ceil(w / 8);
  const tilesY = Math.ceil(h / 8);
  return tilesX * tilesY * 64 * 2;
}

export function computeTemporalUpscalerPrevAtomicBufferBytes(
  inputExtentWidth: number,
  inputExtentHeight: number,
): number {
  return computeTemporalUpscalerPrevAtomicBufferWords(inputExtentWidth, inputExtentHeight) * 4;
}

export function computeTemporalUpscalerReprojectionFieldBytes(
  inputViewportWidth: number,
  inputViewportHeight: number,
): number {
  const w = Math.max(1, Math.trunc(inputViewportWidth));
  const h = Math.max(1, Math.trunc(inputViewportHeight));
  return w * h * 16;
}

export function evaluateTemporalUpscalerAtomicOcclusionCapability(
  input: TemporalUpscalerAtomicOcclusionCapabilityInput,
): TemporalUpscalerAtomicOcclusionCapabilityResult {
  if (!input.supportsCompute) {
    return { supported: false, fallbackReason: 'raster-backend-no-compute-storage-atomics' };
  }
  const maxStageBufs =
    input.maxStorageBuffersPerShaderStage ??
    TEMPORAL_UPSCALER_DEFAULT_MAX_STORAGE_BUFFERS_PER_STAGE;
  if (maxStageBufs < 2) {
    return { supported: false, fallbackReason: 'insufficient-storage-buffers-per-stage' };
  }
  const maxBinding =
    input.maxStorageBufferBindingSize ?? TEMPORAL_UPSCALER_DEFAULT_MAX_STORAGE_BUFFER_BINDING_BYTES;
  if (
    input.requiredPrevAtomicsBytes > maxBinding ||
    input.requiredReprojectionFieldBytes > maxBinding
  ) {
    return { supported: false, fallbackReason: 'max-storage-buffer-binding-size-exceeded' };
  }
  const maxBuf = input.maxBufferSize ?? TEMPORAL_UPSCALER_DEFAULT_MAX_BUFFER_BYTES;
  if (input.requiredPrevAtomicsBytes > maxBuf || input.requiredReprojectionFieldBytes > maxBuf) {
    return { supported: false, fallbackReason: 'max-buffer-size-exceeded' };
  }
  return { supported: true, fallbackReason: null };
}

export class TemporalUpscalerTransientAtomicBuffersController {
  private readonly assets: KernelOwnedAssetApi;
  private readonly featureName: string;
  private readonly useCompute: boolean;
  private readonly maxStageBuffers: number | undefined;
  private readonly maxBindingBytes: number | undefined;
  private readonly maxBufferBytes: number | undefined;

  private prevAtomicsBuf: BufferId | undefined;
  private prevAtomicsBytes = 0;
  private prevAtomicsWords = 0;
  private reprojectionFieldBuf: BufferId | undefined;
  private reprojectionFieldBytes = 0;

  private lastActive = false;
  private lastFallbackReason: string | null;
  private lastInputExtent: readonly [number, number] = [1, 1];
  private lastInputViewport: readonly [number, number] = [1, 1];
  private lastPrevGuideValidRect: readonly [number, number, number, number] = [0, 0, 1, 1];

  constructor(
    assets: KernelOwnedAssetApi,
    featureName: string,
    useCompute: boolean,
    limits?: {
      readonly maxStorageBuffersPerShaderStage?: number | undefined;
      readonly maxStorageBufferBindingSize?: number | undefined;
      readonly maxBufferSize?: number | undefined;
    },
  ) {
    this.assets = assets;
    this.featureName = featureName;
    this.useCompute = useCompute;
    this.maxStageBuffers = limits?.maxStorageBuffersPerShaderStage;
    this.maxBindingBytes = limits?.maxStorageBufferBindingSize;
    this.maxBufferBytes = limits?.maxBufferSize;
    this.lastFallbackReason = useCompute ? null : 'raster-backend-no-compute-storage-atomics';
  }

  canInstallComputeAtomics(): TemporalUpscalerAtomicOcclusionCapabilityResult {
    if (!this.useCompute) {
      return { supported: false, fallbackReason: 'raster-backend-no-compute-storage-atomics' };
    }
    const maxStageBufs =
      this.maxStageBuffers ?? TEMPORAL_UPSCALER_DEFAULT_MAX_STORAGE_BUFFERS_PER_STAGE;
    if (maxStageBufs < 2) {
      return { supported: false, fallbackReason: 'insufficient-storage-buffers-per-stage' };
    }
    return { supported: true, fallbackReason: null };
  }

  prepareFrame(
    inputViewportW: number,
    inputViewportH: number,
    inputExtentW: number,
    inputExtentH: number,
    prevInputViewportW: number,
    prevInputViewportH: number,
  ): {
    readonly active: boolean;
    readonly fallbackReason: string | null;
    readonly prevAtomicsBuf: BufferId;
    readonly reprojectionFieldBuf: BufferId;
  } {
    const vpW = Math.max(1, Math.trunc(inputViewportW));
    const vpH = Math.max(1, Math.trunc(inputViewportH));
    const extW = Math.max(vpW, Math.trunc(inputExtentW));
    const extH = Math.max(vpH, Math.trunc(inputExtentH));
    const pGuideW = Math.max(1, Math.trunc(prevInputViewportW > 0 ? prevInputViewportW : vpW));
    const pGuideH = Math.max(1, Math.trunc(prevInputViewportH > 0 ? prevInputViewportH : vpH));

    this.lastInputViewport = [vpW, vpH];
    this.lastInputExtent = [extW, extH];
    this.lastPrevGuideValidRect = [0, 0, pGuideW, pGuideH];

    const reqWords = computeTemporalUpscalerPrevAtomicBufferWords(extW, extH);
    const reqAtomicBytes = reqWords * 4;
    const reqRfBytes = computeTemporalUpscalerReprojectionFieldBytes(vpW, vpH);
    const cap = evaluateTemporalUpscalerAtomicOcclusionCapability({
      supportsCompute: this.useCompute,
      maxStorageBuffersPerShaderStage: this.maxStageBuffers,
      maxStorageBufferBindingSize: this.maxBindingBytes,
      maxBufferSize: this.maxBufferBytes,
      requiredPrevAtomicsBytes: reqAtomicBytes,
      requiredReprojectionFieldBytes: reqRfBytes,
    });

    if (!cap.supported) {
      this.releaseTransientBuffers();
      this.lastFallbackReason = cap.fallbackReason;
      return {
        active: false,
        fallbackReason: cap.fallbackReason,
        prevAtomicsBuf: 0 as BufferId,
        reprojectionFieldBuf: 0 as BufferId,
      };
    }

    const atomicBuf = this.ensurePrevAtomics(reqWords, reqAtomicBytes);
    const rfBuf = this.ensureReprojectionField(reqRfBytes);
    if (atomicBuf === (0 as BufferId) || rfBuf === (0 as BufferId)) {
      this.releaseTransientBuffers();
      this.lastFallbackReason = 'storage-buffer-allocation-failed';
      return {
        active: false,
        fallbackReason: this.lastFallbackReason,
        prevAtomicsBuf: 0 as BufferId,
        reprojectionFieldBuf: 0 as BufferId,
      };
    }

    this.lastActive = true;
    this.lastFallbackReason = null;
    return {
      active: true,
      fallbackReason: null,
      prevAtomicsBuf: atomicBuf,
      reprojectionFieldBuf: rfBuf,
    };
  }

  getPrevAtomicsBufferId(): BufferId {
    return this.lastActive && this.prevAtomicsBuf !== undefined
      ? this.prevAtomicsBuf
      : (0 as BufferId);
  }

  getReprojectionFieldBufferId(): BufferId {
    return this.lastActive && this.reprojectionFieldBuf !== undefined
      ? this.reprojectionFieldBuf
      : (0 as BufferId);
  }

  isActiveThisFrame(): boolean {
    return this.lastActive;
  }

  inspect(): TemporalUpscalerAtomicOcclusionInspection {
    return {
      active: this.lastActive,
      fallbackReason: this.lastFallbackReason,
      inputExtent: this.lastInputExtent,
      inputViewport: this.lastInputViewport,
      previousGuideValidRect: this.lastPrevGuideValidRect,
      prevAtomicsWords: this.prevAtomicsWords,
      prevAtomicsBytes: this.prevAtomicsBytes,
      reprojectionFieldBytes: this.reprojectionFieldBytes,
    };
  }

  releaseTransientBuffers(): number {
    let count = 0;
    if (this.prevAtomicsBuf !== undefined) {
      this.assets.destroyBuffer(this.prevAtomicsBuf);
      this.prevAtomicsBuf = undefined;
      this.prevAtomicsBytes = 0;
      this.prevAtomicsWords = 0;
      count += 1;
    }
    if (this.reprojectionFieldBuf !== undefined) {
      this.assets.destroyBuffer(this.reprojectionFieldBuf);
      this.reprojectionFieldBuf = undefined;
      this.reprojectionFieldBytes = 0;
      count += 1;
    }
    this.lastActive = false;
    return count;
  }

  dispose(): void {
    this.releaseTransientBuffers();
  }

  private ensurePrevAtomics(words: number, bytes: number): BufferId {
    if (this.prevAtomicsBuf !== undefined && this.prevAtomicsBytes === bytes) {
      return this.prevAtomicsBuf;
    }
    if (this.prevAtomicsBuf !== undefined) {
      this.assets.destroyBuffer(this.prevAtomicsBuf);
      this.prevAtomicsBuf = undefined;
    }
    const res = this.assets.createBuffer(
      {
        size: bytes,
        usage: GPU_BUF_STORAGE | GPU_BUF_COPY_DST | GPU_BUF_COPY_SRC,
        label: `${this.featureName}.prev-atomics`,
      },
      new Uint8Array(bytes),
    );
    if (!res.ok) {
      this.prevAtomicsBytes = 0;
      this.prevAtomicsWords = 0;
      return 0 as BufferId;
    }
    this.prevAtomicsBuf = res.value;
    this.prevAtomicsBytes = bytes;
    this.prevAtomicsWords = words;
    return res.value;
  }

  private ensureReprojectionField(bytes: number): BufferId {
    if (this.reprojectionFieldBuf !== undefined && this.reprojectionFieldBytes === bytes) {
      return this.reprojectionFieldBuf;
    }
    if (this.reprojectionFieldBuf !== undefined) {
      this.assets.destroyBuffer(this.reprojectionFieldBuf);
      this.reprojectionFieldBuf = undefined;
    }
    const res = this.assets.createBuffer(
      {
        size: bytes,
        usage: GPU_BUF_STORAGE | GPU_BUF_COPY_DST | GPU_BUF_COPY_SRC,
        label: `${this.featureName}.reprojection-field`,
      },
      new Uint8Array(bytes),
    );
    if (!res.ok) {
      this.reprojectionFieldBytes = 0;
      return 0 as BufferId;
    }
    this.reprojectionFieldBuf = res.value;
    this.reprojectionFieldBytes = bytes;
    return res.value;
  }
}
