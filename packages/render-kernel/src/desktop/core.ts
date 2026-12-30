import {
  createCabiNativeAddon,
  getGlobalForgeaxNative,
  type NativeExtensionRegistry,
} from '@forgeax/engine-native-runtime/cabi';
import { decodeTangentFrame32Word } from '@forgeax/engine-shader/kernel-frame';

// Opt-in Node-API native Rust wgpu 30 dedicated OS render thread backend for @forgeax/engine-render-kernel.
// Keeps the main `@forgeax/engine-render-kernel` entrypoint 100% browser-portable while enabling
// off-main-thread culling, pass planning, and native Metal/DX12/Vulkan command encoding in Node hosts.

import type { KernelStandardRendererOptions } from '@forgeax/engine-shader/kernel-frame';
import {
  kernelMat4Invert,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Ortho,
  kernelMat4Perspective,
  packKernelMeshChannels,
  packKernelSkinnedMeshChannels,
} from '@forgeax/engine-shader/kernel-frame';
import { FrameRecorder } from '../command-stream.js';
import type {
  FrameSubmitReceipt,
  KernelAssetApi,
  KernelBackendKind,
  KernelCullParams,
  KernelCullSummary,
  KernelDynamicGiRuntimeStats,
  KernelMeshDesc,
  KernelMeshVertexStreamDesc,
  KernelOwnedAssetApi,
  KernelRtCullConfig,
  KernelSceneCulling,
  KernelSceneLightModifierIds,
  KernelSkinnedRtStats,
  KernelSurfaceCacheStats,
  PendingFrameSubmission,
} from '../contract.js';
import {
  EMPTY_KERNEL_SKINNED_RT_STATS,
  EMPTY_KERNEL_SURFACE_CACHE_STATS,
  encodeRtCullConfigPairs,
  isSurfaceCacheAtlasOversubscribed,
  pendingFrameSubmission,
  TEXTURE_FORMAT_R64_UINT,
} from '../contract.js';
import { isByteDynamicSource } from '../dynamic-texture.js';
import {
  err,
  type KernelError,
  kernelErr,
  ok,
  parseKernelErrorCode,
  RejectedSceneDelta,
  type Result,
} from '../errors.js';
import type {
  BufferId,
  DynamicTextureId,
  MaterialId,
  MeshId,
  SamplerId,
  ShaderProgramId,
  TextureId,
} from '../handles.js';
import {
  KERNEL_LIGHT_FUNCTION_FALLBACK_WGSL,
  kernelSceneLightModulationWgsl,
} from '../pipeline/shared-shaders.js';
import { KernelStandardSceneRenderer } from '../pipeline/standard-renderer.js';
import { SceneDeltaWriter } from '../scene-delta.js';
import type { NativeVideoDecoder } from './video.js';
import type { NativeDrawableSize } from './viewport.js';

export {
  type NativeRhiReplaySessionInfo,
  type OpenedNativeRhiReplay,
  type OpenNativeRhiReplayOptions,
  openNativeRhiReplaySession,
} from './rhi-replay.js';
export {
  createNativeWindowPointerLock,
  dispatchNativeWindowUiInput,
  type NativeWindowUiInput,
} from './ui-input.js';
export { type NativeVideoDecoder, NativeVideoLayer } from './video.js';
export { type NativeDrawableSize, type NativeViewport, resolveNativeViewport } from './viewport.js';

function jsonNum(v: number | undefined): string {
  return v !== undefined && Number.isFinite(v) ? String(v) : 'null';
}

export const PIPELINED_CULL_RECORD_FLOATS = 22;
export const PIPELINED_CULL_RECORD_BYTES = PIPELINED_CULL_RECORD_FLOATS * 4;
const EMPTY_CULLS_BYTES = new Uint8Array(0);

/** Reusable scratch buffer for zero-allocation binary cull packing. */
export interface PipelinedCullBinaryScratch {
  f32: Float32Array;
  u32: Uint32Array;
  u8: Uint8Array;
}

/**
 * Packs `KernelCullParams[]` into fixed 88-byte little-endian binary records
 * (`viewProj[16]`, `cameraPos[3]`, `layerMask: u32`, `flags: u32`, `lodBias: f32`),
 * eliminating per-frame JSON formatting and Rust `serde_json` parsing.
 */
export function packPipelinedCullsBinary(
  culls: readonly KernelCullParams[] | undefined,
  scratch?: PipelinedCullBinaryScratch,
): Uint8Array {
  if (culls === undefined || culls.length === 0) return EMPTY_CULLS_BYTES;
  const count = culls.length;
  const neededFloats = count * PIPELINED_CULL_RECORD_FLOATS;
  let f32: Float32Array;
  let u32: Uint32Array;
  let u8: Uint8Array;
  if (scratch !== undefined) {
    if (scratch.f32.length < neededFloats) {
      const cap = Math.max(neededFloats, scratch.f32.length * 2, PIPELINED_CULL_RECORD_FLOATS * 8);
      const buf = new ArrayBuffer(cap * 4);
      scratch.f32 = new Float32Array(buf);
      scratch.u32 = new Uint32Array(buf);
      scratch.u8 = new Uint8Array(buf);
    }
    f32 = scratch.f32;
    u32 = scratch.u32;
    u8 = scratch.u8;
  } else {
    const buf = new ArrayBuffer(neededFloats * 4);
    f32 = new Float32Array(buf);
    u32 = new Uint32Array(buf);
    u8 = new Uint8Array(buf);
  }
  for (let i = 0; i < count; i++) {
    const c = culls[i] as KernelCullParams;
    const base = i * PIPELINED_CULL_RECORD_FLOATS;
    const vp = c.viewProj;
    for (let j = 0; j < 16; j++) {
      f32[base + j] = vp[j] ?? 0;
    }
    const cp = c.cameraPos;
    f32[base + 16] = cp[0] ?? 0;
    f32[base + 17] = cp[1] ?? 0;
    f32[base + 18] = cp[2] ?? 0;
    u32[base + 19] = (c.layerMask ?? 0xffff_ffff) >>> 0;
    u32[base + 20] = (c.flags ?? 0) >>> 0;
    f32[base + 21] = c.lodBias ?? 0;
  }
  return u8.subarray(0, count * PIPELINED_CULL_RECORD_BYTES);
}

/**
 * Serializes `KernelCullParams[]` directly to JSON without allocating intermediate
 * `Array.from(viewProj)` copies or wrapper objects per frame.
 */
export function serializePipelinedCullsJson(
  culls: readonly KernelCullParams[] | undefined,
): string {
  if (culls === undefined || culls.length === 0) return '[]';
  let out = '[';
  for (let i = 0; i < culls.length; i++) {
    const c = culls[i] as KernelCullParams;
    const vp = c.viewProj;
    const cp = c.cameraPos;
    if (i > 0) out += ',';
    out += '{"viewProj":[';
    for (let j = 0; j < vp.length; j++) {
      if (j > 0) out += ',';
      out += jsonNum(vp[j]);
    }
    out += `],"cameraPos":[${jsonNum(cp[0])},${jsonNum(cp[1])},${jsonNum(cp[2])}],"layerMask":${jsonNum(
      c.layerMask ?? 0xffff_ffff,
    )},"flags":${jsonNum(c.flags ?? 0)},"lodBias":${jsonNum(c.lodBias ?? 0)}}`;
  }
  out += ']';
  return out;
}

export interface NativeReadbackTexture {
  readonly width: number;
  readonly height: number;
  readonly pixels: Uint8Array;
}

export interface NativeRhiCaptureOptions {
  /** Number of consecutive frames to capture (default: 1). */
  readonly frames?: number;
  /** Optional output `.rhitape` path written atomically on the native worker without copying raw tape bytes to JS. */
  readonly outputPath?: string;
  /** Maximum byte size for any single snapshotted pre-capture resource (default: 128 MiB). */
  readonly maxResourceBytes?: number;
  /** Total pre-capture snapshot byte budget across all retained resources (default: 2 GiB). */
  readonly byteBudget?: number;
  /** Blob compression policy (`'auto'` | `'gzip'` | `'none'`, default: `'auto'`). */
  readonly compression?: 'auto' | 'gzip' | 'none';
}

export type NativeRhiCaptureResult =
  | {
      readonly kind: 'bytes';
      readonly digest: string;
      readonly bytes: Uint8Array;
    }
  | {
      readonly kind: 'rhi-tape';
      readonly digest: string;
      readonly path: string;
      readonly bytes: number;
    };

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr32(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n));
}

/** Pure-JS FIPS 180-4 SHA-256 (zero `node:crypto` dependency so V8 Host `native-cabi` stays self-contained). */
function hasRhiTapeMagic(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 19 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x48 &&
    bytes[2] === 0x49 &&
    bytes[3] === 0x54 &&
    bytes[4] === 0x41 &&
    bytes[5] === 0x50 &&
    bytes[6] === 0x45
  );
}

function decodeNativeRhiCapturePayload(
  raw: Uint8Array,
): Result<NativeRhiCaptureResult, KernelError> {
  const copy = new Uint8Array(raw.byteLength);
  copy.set(raw);
  if (hasRhiTapeMagic(copy)) {
    return ok({
      kind: 'bytes',
      digest: sha256Prefixed(copy),
      bytes: copy,
    });
  }
  try {
    const text = new TextDecoder().decode(copy);
    const parsed = JSON.parse(text) as {
      kind?: string;
      digest?: string;
      path?: string;
      bytes?: number;
    };
    if (
      parsed.kind === 'rhi-tape' &&
      typeof parsed.digest === 'string' &&
      typeof parsed.path === 'string' &&
      typeof parsed.bytes === 'number'
    ) {
      return ok({
        kind: 'rhi-tape',
        digest: parsed.digest,
        path: parsed.path,
        bytes: parsed.bytes,
      });
    }
    return kernelErr(
      'kernel-backend-runtime-error',
      'NativeRenderKernel.captureRhiFrame',
      'valid RHITAPE binary or rhi-tape JSON reference',
      `unexpected capture payload: ${text.slice(0, 120)}`,
    );
  } catch (err) {
    return kernelErr(
      'kernel-backend-runtime-error',
      'NativeRenderKernel.captureRhiFrame',
      'valid RHITAPE binary or rhi-tape JSON reference',
      String(err),
    );
  }
}

function sha256Prefixed(data: Uint8Array): string {
  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const len = data.byteLength;
  const bitLenHi = Math.floor((len * 8) / 0x100000000);
  const bitLenLo = (len * 8) >>> 0;
  const paddedLen = (len + 9 + 63) & ~63;
  const padded = new Uint8Array(paddedLen);
  padded.set(data);
  padded[len] = 0x80;
  const dv = new DataView(padded.buffer);
  dv.setUint32(paddedLen - 8, bitLenHi, false);
  dv.setUint32(paddedLen - 4, bitLenLo, false);

  const w = new Uint32Array(64);
  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = dv.getUint32(off + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const w15 = w[i - 15] ?? 0;
      const w2 = w[i - 2] ?? 0;
      const s0 = rotr32(w15, 7) ^ rotr32(w15, 18) ^ (w15 >>> 3);
      const s1 = rotr32(w2, 17) ^ rotr32(w2, 19) ^ (w2 >>> 10);
      w[i] = ((w[i - 16] ?? 0) + s0 + (w[i - 7] ?? 0) + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i++) {
      const s1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + (SHA256_K[i] ?? 0) + (w[i] ?? 0)) >>> 0;
      const s0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const hex = (n: number) => (n >>> 0).toString(16).padStart(8, '0');
  return `sha256:${hex(h0)}${hex(h1)}${hex(h2)}${hex(h3)}${hex(h4)}${hex(h5)}${hex(h6)}${hex(h7)}`;
}

export type AndroidBackendPolicy = 'conservative' | 'permissive';

export interface NativeWindowOptions {
  readonly title: string;
  /** Initial logical window width. Use getWindowFacts() for drawable pixels. */
  readonly width: number;
  /** Initial logical window height. Use getWindowFacts() for drawable pixels. */
  readonly height: number;
  readonly fullscreen?: boolean;
  /** Android-only Vulkan vs GLES 3.2 admission policy ('conservative' for WebGLRenderer, 'permissive' for WebGPURenderer). */
  readonly androidBackendPolicy?: AndroidBackendPolicy;
  /** Optional cache directory path for Android Vulkan crash-watchdog probe persistence. */
  readonly probeCacheDir?: string;
}

export interface NativeWindowFacts extends NativeDrawableSize {
  readonly visible: boolean;
  /** Present on desktop windows that can switch to borderless fullscreen. */
  readonly fullscreen?: boolean;
  readonly safeAreaTop?: number;
  readonly safeAreaRight?: number;
  readonly safeAreaBottom?: number;
  readonly safeAreaLeft?: number;
}

export interface NativeWindowEvent {
  readonly kind:
    | 'close-requested'
    | 'resized'
    | 'scale-changed'
    | 'redraw'
    | 'focus'
    | 'visibility'
    | 'key-down'
    | 'key-up'
    | 'pointer-move'
    | 'pointer-down'
    | 'pointer-up'
    | 'pointer-wheel'
    | 'pointer-pinch'
    | 'pointer-leave'
    | 'pointer-relative'
    | 'ime-preedit'
    | 'ime-commit'
    | 'ime-cancel'
    | string;
  readonly width?: number;
  readonly height?: number;
  readonly scaleFactor?: number;
  readonly focused?: boolean;
  readonly visible?: boolean;
  readonly code?: string;
  readonly key?: string;
  readonly text?: string;
  readonly repeat?: boolean;
  readonly shiftKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly altKey?: boolean;
  readonly metaKey?: boolean;
  readonly x?: number;
  readonly y?: number;
  readonly dx?: number;
  readonly dy?: number;
  /** For wheel events, dx and dy are line counts when true, physical pixels otherwise. */
  readonly wheelLines?: boolean;
  /** Incremental scale minus one, independent of the drawable pixel ratio. */
  readonly magnification?: number;
  readonly button?: 'left' | 'right' | 'middle' | string;
  readonly generation?: number;
}

export interface NativeThreadStats {
  readonly submittedFrames: number;
  readonly completedFrames: number;
  readonly lastCompletedFrameId: number;
  readonly inFlightFrames: number;
  readonly totalPlanUs: number;
  readonly totalEncodeSubmitUs: number;
  readonly lastPlanUs: number;
  readonly lastEncodeSubmitUs: number;
  /** Render-thread host intervals within encodeSubmit. Older addons may omit these counters. */
  readonly totalSyncGpuUs?: number;
  readonly totalEncodeUs?: number;
  readonly totalVelloUiUs?: number;
  readonly totalAcquireUs?: number;
  readonly totalHalEncodeUs?: number;
  readonly totalSubmitUs?: number;
  readonly totalPresentUs?: number;
  readonly totalGpuWaitUs?: number;
  readonly lastSyncGpuUs?: number;
  readonly lastEncodeUs?: number;
  readonly lastVelloUiUs?: number;
  readonly lastAcquireUs?: number;
  readonly lastHalEncodeUs?: number;
  readonly lastSubmitUs?: number;
  readonly lastPresentUs?: number;
  readonly lastGpuWaitUs?: number;
  /** Tracked submission indices at the last frame boundary, including potentially completed work. */
  readonly gpuInFlightCount?: number;
  readonly dirtyRowsUploaded: number;
  readonly dirtyRangeWrites: number;
  readonly materialUploads: number;
  readonly surfacePresents: number;
  readonly gpuMemoryBytes: number;
  readonly poolMemoryBytes: number;
  readonly deviceGeneration: number;
  readonly recoveryCount: number;
  readonly lastPassCount?: number;
  readonly lastDrawCount?: number;
  readonly lastSceneDrawCount?: number;
  readonly lastTriangleCount?: number;
  readonly surfaceFormat?: string;
  readonly adapterName: string;
  readonly backendName: string;
  readonly adapterDriver?: string;
  readonly adapterDriverInfo?: string;
  readonly textureCompressionBc?: boolean;
  readonly textureCompressionEtc2?: boolean;
  readonly textureCompressionAstc?: boolean;
  readonly timestampQuery?: boolean;
  readonly timestampPeriodNs?: number;
  readonly peakMeshRetiringBytes?: number;
  readonly maxTextureArrayLayers?: number;
  readonly rayQuery?: boolean;
  readonly shaderF16?: boolean;
  readonly textureAtomic64?: boolean;
  readonly float16StorageLoadMask?: number;
  readonly maxBlasPrimitiveCount?: number;
  readonly maxBlasGeometryCount?: number;
  readonly maxTlasInstanceCount?: number;
  readonly rtBlasCount?: number;
  readonly rtCompactedBlasCount?: number;
  readonly rtTlasInstanceCount?: number;
  readonly rtFarFieldInstanceCount?: number;
  readonly rtTriangleCount?: number;
  readonly surfaceCache?: KernelSurfaceCacheStats;
  readonly skinnedRt?: KernelSkinnedRtStats;
}

/** Projects `NativeThreadStats` into the portable `KernelDynamicGiRuntimeStats` contract. */
export function toKernelDynamicGiRuntimeStats(
  stats: NativeThreadStats,
): KernelDynamicGiRuntimeStats {
  const rawSc = stats.surfaceCache;
  const totalTexels = rawSc?.totalTexels ?? 0;
  const occupiedTexels = rawSc?.occupiedTexels ?? 0;
  const atlasOccupancy =
    rawSc?.atlasOccupancy ?? (totalTexels > 0 ? occupiedTexels / totalTexels : 0);
  const downgradedCards = rawSc?.downgradedCards ?? 0;
  const evictedPages = rawSc?.evictedPages ?? 0;
  const surfaceCache: KernelSurfaceCacheStats =
    rawSc === undefined
      ? EMPTY_KERNEL_SURFACE_CACHE_STATS
      : {
          ...rawSc,
          atlasOccupancy,
          oversubscribed:
            rawSc.oversubscribed ||
            isSurfaceCacheAtlasOversubscribed({
              atlasOccupancy,
              downgradedCards,
              evictedPages,
            }),
        };
  const skinnedRt: KernelSkinnedRtStats = stats.skinnedRt ?? EMPTY_KERNEL_SKINNED_RT_STATS;
  return {
    rayQuery: stats.rayQuery === true,
    rtBlasCount: stats.rtBlasCount ?? 0,
    rtCompactedBlasCount: stats.rtCompactedBlasCount ?? 0,
    rtTlasInstanceCount: stats.rtTlasInstanceCount ?? 0,
    rtFarFieldInstanceCount: stats.rtFarFieldInstanceCount ?? 0,
    rtTriangleCount: stats.rtTriangleCount ?? 0,
    surfaceCache,
    skinnedRt,
  };
}

export interface NativeAddonHandle {
  createOffscreen(): NativeAddonHandle;
  importOffscreenTexture(source: NativeAddonHandle, texture: number): number;
  pollWindowEvents(): NativeWindowEvent[];
  resizeWindow(width: number, height: number): void;
  windowSize(): number[];
  windowFacts(): NativeWindowFacts;
  setWindowFullscreen?(enabled: boolean): boolean;
  requestRedraw(): void;
  setPointerLock(locked: boolean): boolean;
  setFullscreen?(fullscreen: boolean): boolean;
  setImeArea(area?: number[] | null): number;
  createMesh(descJson: string, vertexBytes: Uint8Array, indexBytes?: Uint8Array): number;
  setMeshExternalVertexBuffer(id: number, bufferId: number): void;
  updateMeshVertices?(id: number, vertexBytes: Uint8Array): void;
  updateMeshIndices?(id: number, indexBytes: Uint8Array, byteOffset?: number): void;
  updateMeshSubmeshes?(id: number, submeshesJson: string): void;
  destroyMesh(id: number): void;
  createTexture(descJson: string, initialBytes?: Uint8Array): number;
  destroyTexture(id: number): void;
  createDynamicTexture(width: number, height: number, formatCode: number): number;
  uploadDynamicTexture(
    id: number,
    revision: number,
    width: number,
    height: number,
    bytes: Uint8Array,
    asyncUpload?: boolean,
  ): boolean;
  uploadDynamicTextureAsync?(
    id: number,
    revision: number,
    width: number,
    height: number,
    bytes: Uint8Array,
  ): void;
  destroyDynamicTexture(id: number): void;
  createBuffer(descJson: string, initialBytes?: Uint8Array): number;
  writeBuffer(id: number, offset: number, bytes: Uint8Array): void;
  destroyBuffer(id: number): void;
  beginReadBuffer?(id: number, size: number): number;
  pollReadBuffer?(ticketId: number): Uint8Array;
  createSampler(descJson: string): number;
  destroySampler(id: number): void;
  registerShaderProgram(descJson: string): number;
  destroyShaderProgram(id: number): void;
  createMaterial(descJson: string, initialParamBytes: Uint8Array): number;
  updateMaterialParams?(id: number, paramBytes: Uint8Array): void;
  destroyMaterial(id: number): void;
  setSkinJoints?(slotOffset: number, jointMatrices: Float32Array): void;
  uploadVisibleSurfaceData?(
    visibleSurfaceRows: Uint32Array,
    prevObjectsBytes: Uint8Array,
    temporalViewBytes: Uint8Array,
  ): void;
  supportsCompute?(): boolean;
  supportsOcclusionDraws?(): boolean;
  setSceneBoundsEnabled?(enabled: boolean): void;
  sceneBoundsBytes?(): number;
  setSceneOcclusionDrawsEnabled?(enabled: boolean): void;
  sceneOcclusionDrawsBytes?(): number;
  supportsScene4Bgl?(): boolean;
  supportsSplitVertexStreams?(): boolean;
  supportsPrimitiveIndex?(): boolean;
  deviceLimits?(): number[];
  supportsForwardExtras?(): boolean;
  supportsExtendedLighting?(): boolean;
  setSceneLightModifiers?(ies: number, cookie: number, sampler: number, info: number): void;
  setSceneLightFunctionAtlas?(atlas: number, info: number): void;
  setSceneCloudShadow?(map: number): void;
  writeTextureLayer?(id: number, mipLevel: number, layer: number, bytes: Uint8Array): void;
  commitSceneDelta(bytes: Uint8Array): number;
  beginFrame(frameId: number, width: number, height: number): void;
  cull(
    viewProj: Float32Array,
    cameraPos: Float32Array,
    layerMask: number,
    flags: number,
    lodBias: number,
  ): KernelCullSummary;
  submitFrameSync(
    inputCmds: Uint32Array,
    uniformBytes: Uint8Array,
  ): Omit<NativeFrameReceipt, 'status'>;
  readonly supportsQueuedSceneDelta?: boolean;
  enqueueFrame?(
    frameId: number,
    width: number,
    height: number,
    cullsBytes: Uint8Array,
    inputCmds: Uint32Array,
    uniformBytes: Uint8Array,
    deltaBytes?: Uint8Array,
  ): void;
  finishFrame?(
    wait: boolean,
  ): Omit<NativeFrameReceipt, 'status'> | { readonly rejectedSceneDelta: string } | undefined;
  submitPipelinedFrameAsync(
    frameId: number,
    width: number,
    height: number,
    deltaBytes: Uint8Array | null,
    cullsPayload: Uint8Array | string,
    inputCmds: Uint32Array,
    uniformBytes: Uint8Array,
  ): number;
  readbackPoolTexture(slotId: number): { width: number; height: number; pixels: Uint8Array };
  readbackBuffer(bufId: number, offset: number, size: number): Uint8Array;
  readbackTicket(ticketId: number): {
    width: number;
    height: number;
    format: GPUTextureFormat;
    pixels: Uint8Array;
  };
  flush(): void;
  trimPoolTextures(): number;
  recoverDevice(): number;
  armRhiCapture?(optionsJson?: string): number;
  takeRhiCapture?(captureId: number): Uint8Array;
  stats(): NativeThreadStats;
  setPassLabels?(labels: readonly string[]): void;
  setRtCullConfig?(config: KernelRtCullConfig | undefined): void;
  enablePassTiming?(maxPasses?: number, maxFrames?: number): boolean;
  takePassTimingJson?(): string;
  dispose(): void;
}

export interface NativeAddonModule {
  nativeKernelVersion(): string;
  rhiReplayOpen?: (tapeBytes: Uint8Array) => number;
  rhiReplayInfoJson?: (session: number) => string;
  rhiReplayReadResources?: (session: number, requestJson: string) => Uint8Array;
  rhiReplayTimeFrame?: (session: number, optionsJson?: string) => Uint8Array;
  rhiReplayClose?: (session: number) => void;
  NativeRenderKernelHandle: new (
    maxInFlight?: number,
    windowOptionsJson?: string | null,
  ) => NativeAddonHandle;
  NativeUiDocument?: {
    with_resources(
      html: string,
      width: number,
      height: number,
      scale: number,
      font: Uint8Array,
      fontFamily?: string | null,
      baseUrl?: string | null,
    ): unknown;
  };
  NativeVideoDecoder?: new (file: string, loop: boolean) => NativeVideoDecoder;
  NativeCanvas2D?: new (width: number, height: number) => unknown;
  decodeImageRgba?: (bytes: Uint8Array) => {
    readonly width: number;
    readonly height: number;
    readonly data: Uint8Array;
  };
  decodeImageRgbaAsync?: (bytes: Uint8Array) => Promise<{
    readonly width: number;
    readonly height: number;
    readonly data: Uint8Array;
  }>;
  transcodeKtx2NativeAsync?: (
    bytes: Uint8Array,
    targetFormat: string,
  ) => Promise<{
    readonly format: string;
    readonly width: number;
    readonly height: number;
    readonly isSrgb: boolean;
    readonly hasAlpha: boolean;
    readonly levels: readonly {
      readonly level: number;
      readonly width: number;
      readonly height: number;
      readonly byteOffset: number;
      readonly byteLength: number;
    }[];
    readonly data: Uint8Array;
  }>;
  unpackNativeKtx2Async?: (bytes: Uint8Array) => Promise<{
    readonly format: string;
    readonly width: number;
    readonly height: number;
    readonly isSrgb: boolean;
    readonly hasAlpha: boolean;
    readonly levels: readonly {
      readonly level: number;
      readonly width: number;
      readonly height: number;
      readonly byteOffset: number;
      readonly byteLength: number;
    }[];
    readonly data: Uint8Array;
  }>;
  decompressZstdNativeSync?: (bytes: Uint8Array) => Uint8Array;
  decompressZstdNativeAsync?: (bytes: Uint8Array) => Promise<Uint8Array>;
  decodeMeshoptNativeSync?: (
    count: number,
    stride: number,
    source: Uint8Array,
    mode: string,
    filter?: string,
  ) => Uint8Array;
  decodeMeshoptNativeAsync?: (
    count: number,
    stride: number,
    source: Uint8Array,
    mode: string,
    filter?: string,
  ) => Promise<Uint8Array>;
  decodeDracoNativeAsync?: (
    bytes: Uint8Array,
    configJson?: string,
  ) => Promise<{
    readonly numPoints: number;
    readonly index: {
      readonly count: number;
      readonly arrayType: string;
      readonly byteOffset: number;
      readonly byteLength: number;
    } | null;
    readonly attributes: readonly {
      readonly name: string;
      readonly itemSize: number;
      readonly arrayType: string;
      readonly normalized: boolean;
      readonly byteOffset: number;
      readonly byteLength: number;
    }[];
    readonly data: Uint8Array;
  }>;
  extLoadLibraryNative?: (path: string) => string;
  extListJsonNative?: () => string;
  extHasNative?: (name: string) => boolean;
  extInvokeNative?: (name: string, method: string, payload: Uint8Array) => Uint8Array;
  extUnregisterNative?: (name: string) => boolean;
}

export type NativeAddonFallbackLoader = (
  overridePath?: string,
) => Result<NativeAddonModule, KernelError>;

let fallbackLoader: NativeAddonFallbackLoader | null = null;
let cachedCabiAddon: NativeAddonModule | null = null;
let cachedCabiHostRef: unknown = null;

/** Registers a host-specific fallback loader (e.g., Node `.node` dlopen during Phase 1 migration). */
export function registerNativeAddonFallbackLoader(loader: NativeAddonFallbackLoader | null): void {
  fallbackLoader = loader;
}

export function loadNativeAddon(overridePath?: string): Result<NativeAddonModule, KernelError> {
  // Prefer Layer 2 C-ABI bindings (`globalThis.__forgeaxNative`) when no explicit `.node` path is forced.
  if (overridePath === undefined || overridePath.length === 0) {
    const cabiHost = getGlobalForgeaxNative();
    if (cabiHost !== undefined) {
      if (cachedCabiAddon === null || cachedCabiHostRef !== cabiHost) {
        try {
          cachedCabiAddon = createCabiNativeAddon(cabiHost) as unknown as NativeAddonModule;
          cachedCabiHostRef = cabiHost;
        } catch (error) {
          return kernelErr(
            'kernel-capability-unsupported',
            'NativeRenderKernel',
            'compatible Layer 2 C-ABI bindings',
            String(error),
          );
        }
      }
      return ok(cachedCabiAddon);
    }
  }
  if (fallbackLoader !== null) {
    return fallbackLoader(overridePath);
  }
  return kernelErr(
    'kernel-capability-unsupported',
    'NativeRenderKernel',
    'Layer 2 C-ABI bindings (`globalThis.__forgeaxNative`) or registered native addon loader',
    'Run inside `forgeax-v8-host` or import `@forgeax/engine-render-kernel/native` on Node.js',
  );
}

export function openNativeVideo(
  path: string,
  options: { readonly loop?: boolean; readonly addonPath?: string } = {},
): Result<NativeVideoDecoder, KernelError> {
  const addon = loadNativeAddon(options.addonPath);
  if (!addon.ok) return addon;
  const Decoder = addon.value.NativeVideoDecoder;
  if (!Decoder)
    return kernelErr(
      'kernel-capability-unsupported',
      'openNativeVideo',
      'native AVC decoder export',
      'rebuild @forgeax/engine-native-runtime (`pnpm --filter @forgeax/engine-native-runtime build:native`)',
    );
  try {
    return ok(new Decoder(path, options.loop ?? false));
  } catch (error) {
    return kernelErr(
      'kernel-backend-runtime-error',
      'openNativeVideo',
      'readable local AVC clip',
      String(error),
    );
  }
}

/**
 * Returns `true` when Layer 2 C-ABI bindings (`globalThis.__forgeaxNative`) or a
 * Node `forgeax-native.<platform>-<arch>.node` addon (via workspace build,
 * `addonPath`, or `FORGEAX_NATIVE_ADDON_PATH`) can be loaded. Published
 * `@forgeax/engine` npm tarballs ship only the portable WASM RenderKernel and
 * return `false` unless an explicit or workspace `.node` binary is present.
 */
export function isNativeRenderKernelAvailable(addonPath?: string): boolean {
  return loadNativeAddon(addonPath).ok;
}

export function loadNativeUiDocumentBinding(
  addonPath?: string,
): Result<NonNullable<NativeAddonModule['NativeUiDocument']>, KernelError> {
  const addonRes = loadNativeAddon(addonPath);
  if (!addonRes.ok) return addonRes;
  if (!addonRes.value.NativeUiDocument) {
    return kernelErr(
      'kernel-capability-unsupported',
      'loadNativeUiDocumentBinding',
      'NativeUiDocument native export',
      'rebuild @forgeax/engine-native-runtime (`pnpm --filter @forgeax/engine-native-runtime build:native`) with ui-blitz',
    );
  }
  return ok(addonRes.value.NativeUiDocument);
}

export function loadNativeCanvas2DBinding(
  addonPath?: string,
): Result<NonNullable<NativeAddonModule['NativeCanvas2D']>, KernelError> {
  const addonRes = loadNativeAddon(addonPath);
  if (!addonRes.ok) return addonRes;
  if (!addonRes.value.NativeCanvas2D) {
    return kernelErr(
      'kernel-capability-unsupported',
      'loadNativeCanvas2DBinding',
      'NativeCanvas2D native export',
      'rebuild @forgeax/engine-native-runtime (`pnpm --filter @forgeax/engine-native-runtime build:native`) with ui-blitz Canvas2D',
    );
  }
  return ok(addonRes.value.NativeCanvas2D);
}

export interface NativeCodecTranscoderBridge {
  transcodeKtx2Async(
    bytes: Uint8Array,
    targetFormat: GPUTextureFormat,
  ): Promise<{
    readonly format: GPUTextureFormat;
    readonly width: number;
    readonly height: number;
    readonly isSrgb: boolean;
    readonly hasAlpha: boolean;
    readonly levels: readonly {
      readonly width: number;
      readonly height: number;
      readonly byteLength: number;
    }[];
    readonly data: Uint8Array;
  }>;
}

export interface NativeCodecHostBridge extends NativeCodecTranscoderBridge {
  readonly unpackNativeKtx2Async?: (bytes: Uint8Array) => Promise<{
    readonly format: GPUTextureFormat;
    readonly width: number;
    readonly height: number;
    readonly isSrgb: boolean;
    readonly hasAlpha: boolean;
    readonly levels: readonly {
      readonly width: number;
      readonly height: number;
      readonly byteLength: number;
    }[];
    readonly data: Uint8Array;
  }>;
  readonly decompressZstdSync?: (bytes: Uint8Array) => Uint8Array;
  readonly decompressZstdAsync?: (bytes: Uint8Array) => Promise<Uint8Array>;
  readonly decodeMeshoptBufferSync?: (
    count: number,
    stride: number,
    source: Uint8Array,
    mode: 'ATTRIBUTES' | 'TRIANGLES' | 'INDICES',
    filter?: 'NONE' | 'OCTAHEDRAL' | 'QUATERNION' | 'EXPONENTIAL',
  ) => Uint8Array;
  readonly decodeMeshoptBufferAsync?: (
    count: number,
    stride: number,
    source: Uint8Array,
    mode: 'ATTRIBUTES' | 'TRIANGLES' | 'INDICES',
    filter?: 'NONE' | 'OCTAHEDRAL' | 'QUATERNION' | 'EXPONENTIAL',
  ) => Promise<Uint8Array>;
  readonly decodeDracoAsync?: (
    bytes: Uint8Array,
    configJson?: string,
  ) => Promise<{
    readonly numPoints: number;
    readonly index: {
      readonly count: number;
      readonly arrayType: string;
      readonly byteOffset: number;
      readonly byteLength: number;
    } | null;
    readonly attributes: readonly {
      readonly name: string;
      readonly itemSize: number;
      readonly arrayType: string;
      readonly normalized: boolean;
      readonly byteOffset: number;
      readonly byteLength: number;
    }[];
    readonly data: Uint8Array;
  }>;
}

function asUint8(bytes: Uint8Array): Uint8Array {
  return bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
}

function normalizeKtx2Out(out: {
  readonly format: string;
  readonly width: number;
  readonly height: number;
  readonly isSrgb: boolean;
  readonly hasAlpha: boolean;
  readonly levels: readonly {
    readonly width: number;
    readonly height: number;
    readonly byteLength: number;
  }[];
  readonly data: Uint8Array;
}) {
  return {
    format: out.format as GPUTextureFormat,
    width: out.width,
    height: out.height,
    isSrgb: out.isSrgb,
    hasAlpha: out.hasAlpha,
    levels: out.levels.map((l) => ({
      width: l.width,
      height: l.height,
      byteLength: l.byteLength,
    })),
    data: asUint8(out.data),
  };
}

/**
 * Loads the unified Zero-WASM native codec host (Basis KTX2, pre-compressed Zstd KTX2,
 * Zstd, Meshopt, Draco) from either Layer 2 C-ABI (`__forgeaxNative`) or Phase 1 N-API.
 * Pass the returned bridge to `registerNativeCodecHost()` from `@forgeax/engine-codec`.
 */
export function loadNativeCodecHost(
  addonPath?: string,
): Result<NativeCodecHostBridge, KernelError> {
  const addonRes = loadNativeAddon(addonPath);
  if (!addonRes.ok) return addonRes;
  const addon = addonRes.value;
  const transcodeFn = addon.transcodeKtx2NativeAsync;
  if (typeof transcodeFn !== 'function') {
    return kernelErr(
      'kernel-capability-unsupported',
      'loadNativeCodecHost',
      'transcodeKtx2NativeAsync native export',
      'rebuild @forgeax/engine-native-runtime with forgeax-codec-native',
    );
  }
  const unpackFn = addon.unpackNativeKtx2Async;
  const zstdSyncFn = addon.decompressZstdNativeSync;
  const zstdAsyncFn = addon.decompressZstdNativeAsync;
  const meshoptSyncFn = addon.decodeMeshoptNativeSync;
  const meshoptAsyncFn = addon.decodeMeshoptNativeAsync;
  const dracoAsyncFn = addon.decodeDracoNativeAsync;
  return ok({
    transcodeKtx2Async: async (bytes, targetFormat) =>
      normalizeKtx2Out(await transcodeFn(bytes, targetFormat)),
    ...(typeof unpackFn === 'function'
      ? {
          unpackNativeKtx2Async: async (bytes: Uint8Array) =>
            normalizeKtx2Out(await unpackFn(bytes)),
        }
      : {}),
    ...(typeof zstdSyncFn === 'function'
      ? { decompressZstdSync: (bytes: Uint8Array) => asUint8(zstdSyncFn(bytes)) }
      : {}),
    ...(typeof zstdAsyncFn === 'function'
      ? { decompressZstdAsync: async (bytes: Uint8Array) => asUint8(await zstdAsyncFn(bytes)) }
      : {}),
    ...(typeof meshoptSyncFn === 'function'
      ? {
          decodeMeshoptBufferSync: (count, stride, source, mode, filter = 'NONE') =>
            asUint8(meshoptSyncFn(count, stride, source, mode, filter)),
        }
      : {}),
    ...(typeof meshoptAsyncFn === 'function'
      ? {
          decodeMeshoptBufferAsync: async (count, stride, source, mode, filter = 'NONE') =>
            asUint8(await meshoptAsyncFn(count, stride, source, mode, filter)),
        }
      : {}),
    ...(typeof dracoAsyncFn === 'function'
      ? {
          decodeDracoAsync: async (bytes: Uint8Array, configJson = '{}') => {
            const out = await dracoAsyncFn(bytes, configJson);
            return { ...out, data: asUint8(out.data) };
          },
        }
      : {}),
  });
}

/**
 * Loads the Game Native Extension Registry SPI from Layer 2 C-ABI or Phase 1 N-API.
 */
export function loadNativeExtensionRegistry(
  addonPath?: string,
): Result<NativeExtensionRegistry, KernelError> {
  const addonRes = loadNativeAddon(addonPath);
  if (!addonRes.ok) return addonRes;
  const addon = addonRes.value;
  const loadLib = addon.extLoadLibraryNative;
  const listJson = addon.extListJsonNative;
  const hasFn = addon.extHasNative;
  const invokeFn = addon.extInvokeNative;
  const unregisterFn = addon.extUnregisterNative;
  if (
    typeof loadLib !== 'function' ||
    typeof listJson !== 'function' ||
    typeof hasFn !== 'function' ||
    typeof invokeFn !== 'function' ||
    typeof unregisterFn !== 'function'
  ) {
    return kernelErr(
      'kernel-capability-unsupported',
      'loadNativeExtensionRegistry',
      'ext_* native extension SPI exports',
      'rebuild @forgeax/engine-native-runtime with Extension Registry SPI',
    );
  }
  return ok({
    loadLibrary: (path: string) => loadLib(path),
    list: () => JSON.parse(listJson()) as string[],
    has: (name: string) => hasFn(name),
    invoke: (name: string, method: string, payload?: ArrayBufferView | Uint8Array) => {
      const bytes = !payload
        ? new Uint8Array(0)
        : payload instanceof Uint8Array
          ? payload
          : new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength);
      return asUint8(invokeFn(name, method, bytes));
    },
    unregister: (name: string) => unregisterFn(name),
  });
}

/**
 * Loads the Zero-WASM multi-threaded native Basis Universal KTX2 transcoder
 * co-located in the native addon. Register the returned bridge with
 * `registerNativeBasisTranscoder()` from `@forgeax/engine-codec`.
 */
export function loadNativeCodecTranscoder(
  addonPath?: string,
): Result<NativeCodecTranscoderBridge, KernelError> {
  return loadNativeCodecHost(addonPath);
}

export function decodeNativeImageRgba(
  bytes: Uint8Array,
  addonPath?: string,
): Result<
  { readonly width: number; readonly height: number; readonly data: Uint8Array },
  KernelError
> {
  const addonRes = loadNativeAddon(addonPath);
  if (!addonRes.ok) return addonRes;
  if (typeof addonRes.value.decodeImageRgba !== 'function') {
    return kernelErr(
      'kernel-capability-unsupported',
      'decodeNativeImageRgba',
      'decodeImageRgba native export',
      'rebuild @forgeax/engine-native-runtime (`pnpm --filter @forgeax/engine-native-runtime build:native`)',
    );
  }
  try {
    const img = addonRes.value.decodeImageRgba(bytes);
    return ok({
      width: img.width,
      height: img.height,
      data: img.data instanceof Uint8Array ? img.data : new Uint8Array(img.data),
    });
  } catch (error) {
    return kernelErr(
      'kernel-backend-runtime-error',
      'decodeNativeImageRgba',
      'valid PNG or JPEG image bytes',
      String(error),
    );
  }
}

export async function decodeNativeImageRgbaAsync(
  bytes: Uint8Array,
  addonPath?: string,
): Promise<
  Result<
    { readonly width: number; readonly height: number; readonly data: Uint8Array },
    KernelError
  >
> {
  const addonRes = loadNativeAddon(addonPath);
  if (!addonRes.ok) return addonRes;
  if (typeof addonRes.value.decodeImageRgbaAsync === 'function') {
    try {
      const img = await addonRes.value.decodeImageRgbaAsync(bytes);
      return ok({
        width: img.width,
        height: img.height,
        data: img.data instanceof Uint8Array ? img.data : new Uint8Array(img.data),
      });
    } catch (error) {
      return kernelErr(
        'kernel-backend-runtime-error',
        'decodeNativeImageRgbaAsync',
        'valid PNG or JPEG image bytes',
        String(error),
      );
    }
  }
  return decodeNativeImageRgba(bytes, addonPath);
}

export interface CreateNativeRenderKernelOptions {
  /** Maximum number of async pipelined frames in flight on the dedicated OS render thread (default 2). */
  readonly maxInFlight?: number;
  /** Optional native OS window for direct zero-copy `wgpu::Surface` presentation via `SURFACE_SWAPCHAIN_HANDLE`. */
  readonly window?: NativeWindowOptions;
  /** Allow the display consumer to join the render thread at the next draw. */
  readonly queueDisplaySubmission?: boolean;
  /** Optional explicit path to a prebuilt/relocated `forgeax-native.<platform>-<arch>.node` binary. */
  readonly addonPath?: string;
}

export interface NativeFrameReceipt extends FrameSubmitReceipt {
  readonly executedPasses: number;
  readonly planUs: number;
  readonly encodeSubmitUs: number;
}

export interface NativeKernelAssetApi extends KernelOwnedAssetApi {
  readonly sceneCulling?: KernelSceneCulling;
  setMeshExternalVertexBuffer(
    id: MeshId,
    bufferId: BufferId | undefined,
  ): Result<void, KernelError>;
  getSceneRowToObjectId?(): ArrayLike<number>;
}

interface NativeCanvasFrame {
  readonly id: TextureId;
  readonly width: number;
  readonly height: number;
}

export interface NativeOffscreenCanvasTarget {
  readonly kernel: NativeRenderKernel;
  presentCanvas(frame: NativeCanvasFrame | null): void;
  dispose(): void;
}

/**
 * Native Rust wgpu 30 RenderKernel running on a dedicated OS render thread via napi-rs.
 * Accepts the exact same binary SceneDelta (`FXK1`) and FrameRecorder bytecode as TS/WASM kernels
 * and adds non-blocking `submitPipelinedFrameAsync` to keep JS main-thread render overhead near zero.
 */
function applyMirroredUpserts(
  dv: DataView,
  cursor: number,
  count: number,
  objectIds: number[],
  objectToRow: Map<number, number>,
): void {
  for (let i = 0; i < count; i++) {
    const oid = dv.getUint32(cursor + i * 56, true);
    if (oid !== 0 && !objectToRow.has(oid)) {
      objectToRow.set(oid, objectIds.length);
      objectIds.push(oid);
    }
  }
}

function applyMirroredRemovals(
  dv: DataView,
  cursor: number,
  count: number,
  objectIds: number[],
  objectToRow: Map<number, number>,
): void {
  for (let i = 0; i < count; i++) {
    const oid = dv.getUint32(cursor + i * 4, true);
    const row = objectToRow.get(oid);
    if (row === undefined) continue;
    objectToRow.delete(oid);
    const lastIdx = objectIds.length - 1;
    if (row !== lastIdx) {
      const movedId = objectIds[lastIdx] as number;
      objectIds[row] = movedId;
      objectToRow.set(movedId, row);
    }
    objectIds.pop();
  }
}

const FIXED_OP_STRIDES: Readonly<Record<number, number>> = {
  3: 68,
  5: 36,
  8: 96,
  11: 4,
};

function advanceSceneDeltaOpCursor(
  dv: DataView,
  cursor: number,
  end: number,
  opCode: number,
  countOrLen: number,
  objectIds: number[],
  objectToRow: Map<number, number>,
): number {
  if (opCode === 0x01) {
    const needed = countOrLen * 56;
    if (cursor + needed > end) return -1;
    applyMirroredUpserts(dv, cursor, countOrLen, objectIds, objectToRow);
    return cursor + needed;
  }
  if (opCode === 0x02) {
    const needed = countOrLen * 4;
    if (cursor + needed > end) return -1;
    applyMirroredRemovals(dv, cursor, countOrLen, objectIds, objectToRow);
    return cursor + needed;
  }
  if (opCode === 0x06) {
    if (cursor + 8 > end) return -1;
    const byteLen = dv.getUint32(cursor + 4, true) >>> 16;
    return cursor + 8 + ((byteLen + 3) & ~3);
  }
  if (opCode === 0x09) return cursor + 64;
  if (opCode === 0x04 || opCode === 0x07 || opCode === 0x0a) {
    return cursor + ((countOrLen + 3) & ~3);
  }
  const stride = FIXED_OP_STRIDES[opCode];
  return stride === undefined ? -1 : cursor + countOrLen * stride;
}

function mirrorSceneDeltaObjectRows(
  bytes: Uint8Array,
  objectIds: number[],
  objectToRow: Map<number, number>,
): void {
  if (bytes.byteLength < 64 || (bytes.byteLength & 3) !== 0) return;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (dv.getUint32(0, true) !== 0x4658_4b31 || dv.getUint32(4, true) !== 2) return;
  const flags = dv.getUint32(20, true);
  const opCount = dv.getUint32(24, true);
  const end = 64 + dv.getUint32(28, true);
  if (end > bytes.byteLength) return;
  if ((flags & 0x5) !== 0) {
    objectIds.length = 0;
    objectToRow.clear();
  }
  let cursor = 64;
  for (let op = 0; op < opCount; op++) {
    if (cursor + 8 > end) return;
    const opCode = dv.getUint32(cursor, true) & 0xffff;
    const countOrLen = dv.getUint32(cursor + 4, true);
    cursor = advanceSceneDeltaOpCursor(
      dv,
      cursor + 8,
      end,
      opCode,
      countOrLen,
      objectIds,
      objectToRow,
    );
    if (cursor < 0 || cursor > end) return;
  }
}

export class NativeRenderKernel {
  readonly backendKind: KernelBackendKind = 'rust-wgpu-native';
  readonly mode = 'native' as const;
  readonly supportsCompute: boolean;
  readonly supportsScene4Bgl: boolean;
  readonly supportsForwardExtras: boolean;
  readonly supportsExtendedLighting: boolean;
  private sceneAccelSupported = false;
  private deviceCaps = {
    textureAtomic64: false,
    float16StorageLoadMask: 0,
    textureCompressionBc: false,
    textureCompressionEtc2: false,
    textureCompressionAstc: false,
    timestampPeriodNs: undefined as number | undefined,
    uniformShadowGather: false,
  };
  private specializeOpaquePbr = false;
  private enabledShaderF16 = false;
  get supportsShaderF16(): boolean {
    return this.enabledShaderF16;
  }
  readonly version: string;
  readonly assets: NativeKernelAssetApi;

  private indirectOcclusionSupported: boolean | undefined;
  private readonly handle: NativeAddonHandle;
  private readonly deltaWriter = new SceneDeltaWriter();
  private readonly sceneRowObjectIds: number[] = [];
  private readonly sceneObjectToRow = new Map<number, number>();
  private readonly recorder = new FrameRecorder();
  private readonly camScratch = new Float32Array(3);
  private readonly trimListeners = new Set<() => void>();
  private trimmingPool = false;
  readonly supportsQueuedSceneDelta: boolean;
  readonly enqueueFrame?: (
    recorder: FrameRecorder,
    culls: readonly KernelCullParams[],
    delta?: SceneDeltaWriter,
  ) => Result<PendingFrameSubmission, KernelError>;
  private pendingFrameId = 0;
  private pendingWidth = 1;
  private pendingHeight = 1;
  private sceneLightModulationWgsl: string | undefined;
  private readonly boundLightModifiers = new Uint32Array(4);
  private boundLightFunctionAtlas = 0;
  private boundLightFunctionInfo = 0;
  private boundCloudShadow = 0;
  private rtCullConfig: KernelRtCullConfig | undefined;
  private disposed = false;
  private readonly pendingRhiCaptures = new Map<
    number,
    (res: Result<NativeRhiCaptureResult, KernelError>) => void
  >();
  private rhiCapturePollTimer: ReturnType<typeof setTimeout> | null = null;

  private createQueuedDisplayEnqueue(
    enqueue: NonNullable<NativeAddonHandle['enqueueFrame']>,
    finish: NonNullable<NativeAddonHandle['finishFrame']>,
  ): NonNullable<NativeRenderKernel['enqueueFrame']> {
    return (recorder, culls, delta) => {
      if (delta && !this.supportsQueuedSceneDelta)
        return kernelErr(
          'kernel-capability-unsupported',
          'NativeRenderKernel.enqueueFrame',
          'queued scene support',
          'Commit the scene synchronously first.',
        );
      const bytes = delta?.finish();
      this.appendRtCullConfigCarrier(recorder);
      const queued = this.wrap('enqueueFrame', () =>
        enqueue(
          this.pendingFrameId,
          this.pendingWidth,
          this.pendingHeight,
          packPipelinedCullsBinary(culls, this.cullBinaryScratch),
          recorder.commandSlice,
          recorder.uniformDataSlice,
          bytes,
        ),
      );
      if (!queued.ok) return queued;
      const expected = this.pendingFrameId;
      return ok(
        pendingFrameSubmission((wait) => {
          const receipt = this.wrap('finishFrame', () => {
            const value = finish(wait);
            if (value === undefined) {
              if (wait) throw new Error('Native frame join returned no receipt');
              return undefined;
            }
            if ('rejectedSceneDelta' in value) return value;
            if (value.frameId !== expected) throw new Error('Native frame receipt mismatch');
            return this.frameReceipt(value);
          });
          if (!receipt.ok || receipt.value !== undefined) {
            if (this.pendingRhiCaptures.size > 0) this.pollPendingRhiCaptures();
          }
          if (!receipt.ok) {
            // Planning and execution failures consume a successfully applied delta.
            if (bytes) this.mirrorAcceptedScene(bytes);
            return receipt;
          }
          const value = receipt.value;
          if (value === undefined) return undefined;
          if ('rejectedSceneDelta' in value) {
            return err(
              new RejectedSceneDelta({
                code: parseKernelErrorCode(value.rejectedSceneDelta),
                owner: 'NativeRenderKernel.commitSceneDelta',
                expected: 'a valid queued scene revision',
                hint: 'The scene was rejected before frame planning.',
              }),
            );
          }
          if (bytes) this.mirrorAcceptedScene(bytes);
          return ok(value);
        }),
      );
    };
  }

  constructor(
    private readonly addon: NativeAddonModule,
    maxInFlight = 2,
    window?: NativeWindowOptions,
    handle?: NativeAddonHandle,
    queueDisplaySubmission = false,
  ) {
    this.version = addon.nativeKernelVersion();
    this.handle =
      handle ??
      new addon.NativeRenderKernelHandle(
        maxInFlight,
        window !== undefined ? JSON.stringify(window) : null,
      );
    const enqueue = this.handle.enqueueFrame?.bind(this.handle);
    const finish = this.handle.finishFrame?.bind(this.handle);
    this.supportsQueuedSceneDelta = this.handle.supportsQueuedSceneDelta === true;
    if (queueDisplaySubmission && window && enqueue && finish) {
      this.enqueueFrame = this.createQueuedDisplayEnqueue(enqueue, finish);
    }
    this.supportsScene4Bgl = this.handle.supportsScene4Bgl?.() ?? true;
    this.supportsCompute = this.handle.supportsCompute?.() ?? this.supportsScene4Bgl;
    this.supportsForwardExtras = this.handle.supportsForwardExtras?.() ?? this.supportsScene4Bgl;
    this.supportsExtendedLighting = this.handle.supportsExtendedLighting?.() ?? false;
    this.refreshNativeCapabilities();
    const updateMeshVertices = this.handle.updateMeshVertices?.bind(this.handle);
    const updateMeshIndices = this.handle.updateMeshIndices?.bind(this.handle);
    const updateMeshSubmeshes = this.handle.updateMeshSubmeshes?.bind(this.handle);
    const updateMaterialParams = this.handle.updateMaterialParams?.bind(this.handle);
    const setSkinJoints = this.handle.setSkinJoints?.bind(this.handle);
    const uploadVisibleSurfaceData = this.handle.uploadVisibleSurfaceData?.bind(this.handle);
    const splitVertexStreams = this.handle.supportsSplitVertexStreams?.() === true;
    const sceneCulling = this.createSceneCullingApi();
    const sceneLighting = this.createSceneLightingApi();
    this.assets = {
      supportsSplitVertexStreams: splitVertexStreams,
      createMesh: (desc, vertexBytes, indexBytes) => {
        const { cleanDesc, interleavedBytes } = splitVertexStreams
          ? { cleanDesc: desc, interleavedBytes: vertexBytes }
          : reinterleaveStandardMeshStreams(desc, vertexBytes);
        return this.wrap(
          'createMesh',
          () =>
            this.handle.createMesh(
              JSON.stringify(cleanDesc),
              interleavedBytes,
              indexBytes,
            ) as MeshId,
        );
      },
      setMeshExternalVertexBuffer: (id, bufferId) =>
        this.wrap('setMeshExternalVertexBuffer', () =>
          this.handle.setMeshExternalVertexBuffer(id, bufferId ?? 0),
        ),
      ...(updateMeshVertices === undefined
        ? {}
        : {
            updateMeshVertices: (id: MeshId, bytes: Uint8Array) =>
              this.wrap('updateMeshVertices', () => updateMeshVertices(id, bytes)),
          }),
      ...(updateMeshIndices === undefined
        ? {}
        : {
            updateMeshIndices: (id: MeshId, bytes: Uint8Array, byteOffset = 0) =>
              this.wrap('updateMeshIndices', () => updateMeshIndices(id, bytes, byteOffset)),
          }),
      ...(updateMeshSubmeshes === undefined
        ? {}
        : {
            updateMeshSubmeshes: (id: MeshId, submeshes) =>
              this.wrap('updateMeshSubmeshes', () =>
                updateMeshSubmeshes(id, JSON.stringify(submeshes)),
              ),
          }),
      destroyMesh: (id) => this.wrap('destroyMesh', () => this.handle.destroyMesh(id)),
      nativeEnvPrefilter: true,
      createTexture: (desc, initialBytes) => {
        if (desc.format === TEXTURE_FORMAT_R64_UINT && !this.supportsTextureAtomic64) {
          return kernelErr(
            'kernel-capability-unsupported',
            'NativeRenderKernel.createTexture',
            'atomic r64uint storage',
            'the active device did not negotiate 64-bit image atomics',
          );
        }
        return this.wrap(
          'createTexture',
          () => this.handle.createTexture(JSON.stringify(desc), initialBytes) as TextureId,
        );
      },
      destroyTexture: (id) => this.wrap('destroyTexture', () => this.handle.destroyTexture(id)),
      createDynamicTexture: (desc) =>
        this.wrap(
          'createDynamicTexture',
          () =>
            this.handle.createDynamicTexture(
              desc.width,
              desc.height,
              desc.format,
            ) as DynamicTextureId,
        ),
      uploadDynamicTexture: (id, revision, width, height, source) => {
        if (!isByteDynamicSource(source)) {
          return kernelErr(
            'kernel-backend-runtime-error',
            'NativeRenderKernel.uploadDynamicTexture',
            'Uint8Array / ArrayBufferView byte source',
            'native wgpu thread requires raw pixel bytes rather than DOM canvas/video sources',
            id,
          );
        }
        return this.wrap('uploadDynamicTexture', () =>
          this.handle.uploadDynamicTexture(id, revision, width, height, source),
        );
      },
      uploadDynamicTextureAsync: (id, revision, width, height, source) => {
        if (!isByteDynamicSource(source)) {
          return kernelErr(
            'kernel-backend-runtime-error',
            'NativeRenderKernel.uploadDynamicTextureAsync',
            'Uint8Array / ArrayBufferView byte source',
            'native wgpu thread requires raw pixel bytes rather than DOM canvas/video sources',
            id,
          );
        }
        return this.wrap('uploadDynamicTextureAsync', () => {
          if (typeof this.handle.uploadDynamicTextureAsync === 'function') {
            this.handle.uploadDynamicTextureAsync(id, revision, width, height, source);
          } else {
            this.handle.uploadDynamicTexture(id, revision, width, height, source, true);
          }
        });
      },
      destroyDynamicTexture: (id) =>
        this.wrap('destroyDynamicTexture', () => this.handle.destroyDynamicTexture(id)),
      createBuffer: (desc, initialBytes) =>
        this.wrap(
          'createBuffer',
          () => this.handle.createBuffer(JSON.stringify(desc), initialBytes) as BufferId,
        ),
      writeBuffer: (id, offset, bytes) =>
        this.wrap('writeBuffer', () => this.handle.writeBuffer(id, offset, bytes)),
      destroyBuffer: (id) => this.wrap('destroyBuffer', () => this.handle.destroyBuffer(id)),
      beginReadBuffer: (id, size) => {
        if (typeof this.handle.beginReadBuffer !== 'function') return undefined;
        try {
          return this.handle.beginReadBuffer(id, size);
        } catch {
          return undefined;
        }
      },
      pollReadBuffer: (ticketId) => {
        if (typeof this.handle.pollReadBuffer !== 'function') return undefined;
        try {
          const buf = this.handle.pollReadBuffer(ticketId);
          if (buf.byteLength === 0) return undefined;
          return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
        } catch {
          return undefined;
        }
      },
      createSampler: (desc) =>
        this.wrap(
          'createSampler',
          () => this.handle.createSampler(JSON.stringify(desc)) as SamplerId,
        ),
      destroySampler: (id) => this.wrap('destroySampler', () => this.handle.destroySampler(id)),
      registerShaderProgram: (desc) => {
        if (
          !this.supportsTextureAtomic64 &&
          desc.bindGroupLayouts?.some((group) =>
            group.some((entry) => entry.storageTexture?.access === 'atomic'),
          )
        ) {
          return kernelErr(
            'kernel-capability-unsupported',
            'NativeRenderKernel.registerShaderProgram',
            'atomic r64uint storage',
            'the active device did not negotiate 64-bit image atomics',
          );
        }
        const modulation = this.sceneLightModulationWgsl;
        const resolvedDesc =
          modulation === undefined
            ? desc
            : {
                ...desc,
                code: desc.code.replace(KERNEL_LIGHT_FUNCTION_FALLBACK_WGSL, () => modulation),
              };
        const { vertexStreamMask: _nativeStreamMask, ...nativeDesc } = resolvedDesc;
        const effectiveDesc =
          this.assets.supportsSplitVertexStreams && _nativeStreamMask !== undefined
            ? resolvedDesc
            : nativeDesc;
        const noColorTargets =
          (effectiveDesc.colorFormats !== undefined || effectiveDesc.colorTargets !== undefined) &&
          (effectiveDesc.colorFormats?.length ?? 0) === 0 &&
          (effectiveDesc.colorTargets?.length ?? 0) === 0;
        const payload = noColorTargets ? { ...effectiveDesc, noColorTargets: true } : effectiveDesc;
        return this.wrap(
          'registerShaderProgram',
          () => this.handle.registerShaderProgram(JSON.stringify(payload)) as ShaderProgramId,
        );
      },
      destroyShaderProgram: (id) =>
        this.wrap('destroyShaderProgram', () => this.handle.destroyShaderProgram(id)),
      createMaterial: (desc, initialParamBytes) =>
        this.wrap(
          'createMaterial',
          () => this.handle.createMaterial(JSON.stringify(desc), initialParamBytes) as MaterialId,
        ),
      ...(updateMaterialParams === undefined
        ? {}
        : {
            updateMaterialParams: (id: MaterialId, paramBytes: Uint8Array) =>
              this.wrap('updateMaterialParams', () => updateMaterialParams(id, paramBytes)),
          }),
      destroyMaterial: (id) => this.wrap('destroyMaterial', () => this.handle.destroyMaterial(id)),
      getSceneRowToObjectId: () => this.sceneRowObjectIds,
      ...(setSkinJoints === undefined
        ? {}
        : {
            setSkinJoints: (slotOffset: number, jointMatrices: Float32Array) =>
              this.wrap('setSkinJoints', () => setSkinJoints(slotOffset, jointMatrices)),
          }),
      ...(uploadVisibleSurfaceData === undefined
        ? {}
        : {
            uploadVisibleSurfaceData: (
              visibleSurfaceRows: Uint32Array,
              prevObjectsBytes: Uint8Array,
              temporalViewBytes: Uint8Array,
            ) => {
              uploadVisibleSurfaceData(visibleSurfaceRows, prevObjectsBytes, temporalViewBytes);
            },
          }),
      ...(sceneCulling !== undefined ? { sceneCulling } : {}),
      ...(sceneLighting !== undefined ? { sceneLighting } : {}),
    };
  }

  private createSceneCullingApi(): KernelSceneCulling | undefined {
    const handle = this.handle;
    const {
      supportsOcclusionDraws,
      setSceneBoundsEnabled,
      sceneBoundsBytes,
      setSceneOcclusionDrawsEnabled,
      sceneOcclusionDrawsBytes,
    } = handle;
    // Older native libraries have no such port. Never advertise a partial implementation.
    if (
      !supportsOcclusionDraws ||
      !setSceneBoundsEnabled ||
      !sceneBoundsBytes ||
      !setSceneOcclusionDrawsEnabled ||
      !sceneOcclusionDrawsBytes
    )
      return undefined;
    return {
      // The capability query crosses the render queue. Resolve it once per device, on demand.
      supportsIndirectDraws: () => {
        if (this.disposed) return false;
        this.indirectOcclusionSupported ??= supportsOcclusionDraws.call(handle);
        return this.indirectOcclusionSupported;
      },
      setBoundsEnabled: (enabled) => {
        if (!this.disposed) setSceneBoundsEnabled.call(handle, enabled);
      },
      boundsBytes: () => (this.disposed ? 0 : sceneBoundsBytes.call(handle)),
      setIndirectDrawsEnabled: (enabled) => {
        if (!this.disposed) setSceneOcclusionDrawsEnabled.call(handle, enabled);
      },
      indirectDrawsBytes: () => (this.disposed ? 0 : sceneOcclusionDrawsBytes.call(handle)),
    };
  }

  private createSceneLightingApi(): KernelAssetApi['sceneLighting'] {
    if (
      !this.supportsExtendedLighting ||
      typeof this.handle.setSceneLightModifiers !== 'function' ||
      typeof this.handle.setSceneLightFunctionAtlas !== 'function' ||
      typeof this.handle.writeTextureLayer !== 'function'
    ) {
      return undefined;
    }
    return {
      setProjectionSource: (wgsl: string) => {
        this.sceneLightModulationWgsl = kernelSceneLightModulationWgsl(wgsl);
      },
      setLightModifiers: (ids: KernelSceneLightModifierIds | undefined) => {
        if (this.disposed) return;
        const bound = this.boundLightModifiers;
        const next = [ids?.ies ?? 0, ids?.cookie ?? 0, ids?.sampler ?? 0, ids?.info ?? 0];
        if (next.every((id, i) => bound[i] === id)) return;
        bound.set(next);
        this.handle.setSceneLightModifiers?.(
          next[0] as number,
          next[1] as number,
          next[2] as number,
          next[3] as number,
        );
      },
      setLightFunctionAtlas: (
        ids: { readonly atlas: TextureId; readonly info: BufferId } | undefined,
      ) => {
        if (this.disposed) return;
        const atlas = ids?.atlas ?? 0;
        const info = ids?.info ?? 0;
        if (atlas === this.boundLightFunctionAtlas && info === this.boundLightFunctionInfo) {
          return;
        }
        this.boundLightFunctionAtlas = atlas;
        this.boundLightFunctionInfo = info;
        this.handle.setSceneLightFunctionAtlas?.(atlas, info);
      },
      getLightModifiers: (): KernelSceneLightModifierIds | undefined => {
        const bound = this.boundLightModifiers;
        if (bound[2] === 0 || bound[3] === 0) {
          return undefined;
        }
        return {
          ies: bound[0] !== 0 ? (bound[0] as TextureId) : undefined,
          cookie: bound[1] !== 0 ? (bound[1] as TextureId) : undefined,
          sampler: bound[2] as SamplerId,
          info: bound[3] as BufferId,
        };
      },
      getLightFunctionAtlas: ():
        | { readonly atlas: TextureId; readonly info: BufferId }
        | undefined => {
        if (this.boundLightFunctionAtlas === 0 || this.boundLightFunctionInfo === 0) {
          return undefined;
        }
        return {
          atlas: this.boundLightFunctionAtlas as TextureId,
          info: this.boundLightFunctionInfo as BufferId,
        };
      },
      setCloudShadowMap: (id: TextureId | undefined) => {
        if (this.disposed) return;
        const map = id ?? 0;
        if (map === this.boundCloudShadow) return;
        this.boundCloudShadow = map;
        this.handle.setSceneCloudShadow?.(map);
      },
      writeTextureLayer: (id: TextureId, mipLevel: number, layer: number, bytes: Uint8Array) =>
        this.wrap('writeTextureLayer', () =>
          this.handle.writeTextureLayer?.(id, mipLevel, layer, bytes),
        ),
    };
  }

  private wrap<T>(op: string, fn: () => T): Result<T, KernelError> {
    try {
      return ok(fn());
    } catch (error) {
      return kernelErr(
        'kernel-backend-runtime-error',
        `NativeRenderKernel.${op}`,
        op,
        String(error),
      );
    }
  }

  beginSceneDelta(minBytes?: number): SceneDeltaWriter {
    if (minBytes !== undefined && minBytes > 0) {
      return new SceneDeltaWriter(minBytes);
    }
    return this.deltaWriter;
  }

  commitSceneDelta(writer: SceneDeltaWriter): Result<number, KernelError> {
    const bytes = writer.finish();
    const res = this.wrap('commitSceneDelta', () => this.handle.commitSceneDelta(bytes));
    if (res.ok) this.mirrorAcceptedScene(bytes);
    return res;
  }

  private mirrorAcceptedScene(bytes: Uint8Array): void {
    mirrorSceneDeltaObjectRows(bytes, this.sceneRowObjectIds, this.sceneObjectToRow);
  }

  beginFrame(
    frameId: number,
    surfaceWidth: number,
    surfaceHeight: number,
  ): Result<FrameRecorder, KernelError> {
    const res = this.wrap('beginFrame', () =>
      this.handle.beginFrame(frameId, surfaceWidth, surfaceHeight),
    );
    if (!res.ok) return res;
    this.pendingFrameId = frameId;
    this.pendingWidth = surfaceWidth;
    this.pendingHeight = surfaceHeight;
    this.recorder.reset();
    return ok(this.recorder);
  }

  cull(params: KernelCullParams): Result<KernelCullSummary, KernelError> {
    this.camScratch[0] = params.cameraPos[0];
    this.camScratch[1] = params.cameraPos[1];
    this.camScratch[2] = params.cameraPos[2];
    // N-API already transfers detached JS arrays, including both three-component bounds.
    return this.wrap('cull', () =>
      this.handle.cull(
        params.viewProj,
        this.camScratch,
        params.layerMask ?? 0xffff_ffff,
        params.flags ?? 0,
        params.lodBias ?? 0,
      ),
    );
  }

  private frameReceipt(r: Omit<NativeFrameReceipt, 'status'>): NativeFrameReceipt {
    return {
      frameId: r.frameId,
      sceneRevision: r.sceneRevision,
      status: r.pendingPipelineCount > 0 ? 'pending-pipelines' : 'ready',
      submittedPassCount: r.submittedPassCount,
      mergedPassCount: r.mergedPassCount,
      submittedDrawCount: r.submittedDrawCount,
      submittedSceneDrawCount: r.submittedSceneDrawCount,
      submittedTriangleCount: r.submittedTriangleCount,
      submittedIndirectCount: r.submittedIndirectCount,
      pendingPipelineCount: r.pendingPipelineCount,
      firstMissingObjectId: r.firstMissingObjectId,
      firstMissingSubmesh: r.firstMissingSubmesh,
      poolTextureCount: r.poolTextureCount,
      poolAllocations: r.poolAllocations,
      poolReuses: r.poolReuses,
      executedPasses: r.executedPasses,
      planUs: r.planUs,
      encodeSubmitUs: r.encodeSubmitUs,
      resolvedPhysicalCommands: r.resolvedPhysicalCommands,
      submittedBitmap: r.submittedBitmap,
    };
  }

  /** Updates runtime camera-centered TLAS culling policy for hardware ray tracing. */
  setRtCullConfig(config: KernelRtCullConfig | undefined): void {
    this.rtCullConfig = config;
    if (!this.disposed && typeof this.handle.setRtCullConfig === 'function') {
      this.handle.setRtCullConfig(config);
    }
  }

  getRtCullConfig(): KernelRtCullConfig | undefined {
    return this.rtCullConfig;
  }

  /**
   * Appends a zero-ABI-churn carrier `CMD_PREPARE_SURFACE_CACHE` (`atlasSize = 0`) carrying
   * tagged `SceneRtCullConfig` pairs when hardware ray tracing is active and the native addon
   * does not expose a direct `setRtCullConfig` entrypoint. Zero cost when RT is inactive.
   */
  private appendRtCullConfigCarrier(recorder: FrameRecorder): void {
    const cfg = this.rtCullConfig;
    if (
      cfg === undefined ||
      !this.supportsSceneAccel ||
      typeof this.handle.setRtCullConfig === 'function'
    ) {
      return;
    }
    recorder.prepareSurfaceCache(
      0,
      0 as ShaderProgramId,
      cfg.cameraPos,
      1,
      0,
      encodeRtCullConfigPairs(cfg),
    );
  }

  submitFrame(recorder: FrameRecorder): Result<NativeFrameReceipt, KernelError> {
    this.appendRtCullConfigCarrier(recorder);
    const submitted = this.wrap<NativeFrameReceipt>('submitFrame', () => {
      const r = this.handle.submitFrameSync(recorder.commandSlice, recorder.uniformDataSlice);
      return this.frameReceipt(r);
    });
    if (this.pendingRhiCaptures.size > 0) {
      this.pollPendingRhiCaptures();
    }
    return submitted;
  }

  /**
   * Prepares a reusable FrameRecorder for an async pipelined frame without any synchronous
   * cross-thread `beginFrame` round-trip. Pass the recorded commands to `submitPipelinedFrameAsync`.
   */
  preparePipelinedRecorder(
    frameId: number,
    surfaceWidth: number,
    surfaceHeight: number,
  ): FrameRecorder {
    this.pendingFrameId = frameId;
    this.pendingWidth = surfaceWidth;
    this.pendingHeight = surfaceHeight;
    this.recorder.reset();
    return this.recorder;
  }

  private readonly cullBinaryScratch: PipelinedCullBinaryScratch = (() => {
    const buf = new ArrayBuffer(PIPELINED_CULL_RECORD_BYTES * 8);
    return {
      f32: new Float32Array(buf),
      u32: new Uint32Array(buf),
      u8: new Uint8Array(buf),
    };
  })();

  /**
   * Non-blocking fire-and-forget frame submission to the dedicated OS render thread.
   * Offloads SceneDelta application, frustum/light culling, two-pass RT planning,
   * draw sorting/instancing, and native wgpu encoding/submission off the JS main thread.
   */
  submitPipelinedFrameAsync(
    recorder: FrameRecorder,
    options?: {
      readonly delta?: SceneDeltaWriter;
      readonly culls?: readonly KernelCullParams[];
    },
  ): Result<number, KernelError> {
    const deltaBytes = options?.delta !== undefined ? options.delta.finish() : null;
    const cullsBytes = packPipelinedCullsBinary(options?.culls, this.cullBinaryScratch);
    this.appendRtCullConfigCarrier(recorder);
    const res = this.wrap('submitPipelinedFrameAsync', () =>
      this.handle.submitPipelinedFrameAsync(
        this.pendingFrameId,
        this.pendingWidth,
        this.pendingHeight,
        deltaBytes,
        cullsBytes,
        recorder.commandSlice,
        recorder.uniformDataSlice,
      ),
    );
    if (this.pendingRhiCaptures.size > 0) {
      this.ensureRhiCapturePolling();
    }
    return res;
  }

  readbackPoolTexture(slotId: number): Result<NativeReadbackTexture, KernelError> {
    return this.wrap('readbackPoolTexture', () => {
      const res = this.handle.readbackPoolTexture(slotId);
      return {
        width: res.width,
        height: res.height,
        pixels: new Uint8Array(res.pixels.buffer, res.pixels.byteOffset, res.pixels.byteLength),
      };
    });
  }

  readbackBuffer(bufId: BufferId, offset: number, size: number): Result<Uint8Array, KernelError> {
    return this.wrap('readbackBuffer', () => {
      const buf = this.handle.readbackBuffer(bufId, offset, size);
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    });
  }

  readbackTicketSync(
    ticketId: number,
  ): Result<import('../contract.js').KernelReadbackResult, KernelError> {
    return this.wrap('readbackTicket', () => {
      const res = this.handle.readbackTicket(ticketId);
      return {
        width: res.width,
        height: res.height,
        format: res.format,
        pixels: new Uint8Array(res.pixels.buffer, res.pixels.byteOffset, res.pixels.byteLength),
      };
    });
  }

  async readbackTicket(
    ticketId: number,
  ): Promise<Result<import('../contract.js').KernelReadbackResult, KernelError>> {
    return this.readbackTicketSync(ticketId);
  }

  pollWindowEvents(): Result<readonly NativeWindowEvent[], KernelError> {
    return this.wrap('pollWindowEvents', () => this.handle.pollWindowEvents());
  }

  resizeWindow(width: number, height: number): Result<void, KernelError> {
    return this.wrap('resizeWindow', () => this.handle.resizeWindow(width, height));
  }

  getWindowPhysicalSize(): Result<readonly [number, number], KernelError> {
    return this.wrap('getWindowPhysicalSize', () => {
      const sz = this.handle.windowSize();
      return [sz[0] ?? 0, sz[1] ?? 0] as const;
    });
  }

  getWindowFacts(): Result<NativeWindowFacts, KernelError> {
    return this.wrap('getWindowFacts', () => this.handle.windowFacts());
  }

  /** Requests a desktop window mode change; read getWindowFacts() for the resulting mode. */
  setWindowFullscreen(enabled: boolean): Result<boolean, KernelError> {
    return this.wrap(
      'setWindowFullscreen',
      () => this.handle.setWindowFullscreen?.(enabled) ?? false,
    );
  }

  requestRedraw(): Result<void, KernelError> {
    return this.wrap('requestRedraw', () => this.handle.requestRedraw());
  }

  setPointerLock(locked: boolean): Result<boolean, KernelError> {
    return this.wrap('setPointerLock', () => this.handle.setPointerLock(locked));
  }

  setFullscreen(fullscreen: boolean): Result<boolean, KernelError> {
    return this.wrap('setFullscreen', () =>
      typeof this.handle.setFullscreen === 'function'
        ? this.handle.setFullscreen(fullscreen)
        : false,
    );
  }

  setImeArea(area: readonly [number, number, number, number] | null): Result<number, KernelError> {
    return this.wrap('setImeArea', () =>
      this.handle.setImeArea(area === null ? null : [area[0], area[1], area[2], area[3]]),
    );
  }

  flush(): Result<void, KernelError> {
    return this.wrap('flush', () => this.handle.flush());
  }

  registerTrimListener(listener: () => void): () => void {
    this.trimListeners.add(listener);
    return () => {
      this.trimListeners.delete(listener);
    };
  }

  trimPoolTextures(): Result<number, KernelError> {
    if (!this.trimmingPool && this.trimListeners.size > 0) {
      this.trimmingPool = true;
      try {
        for (const listener of Array.from(this.trimListeners)) {
          listener();
        }
      } finally {
        this.trimmingPool = false;
      }
    }
    return this.wrap('trimPoolTextures', () => this.handle.trimPoolTextures());
  }

  get supportsSceneAccel(): boolean {
    return this.sceneAccelSupported;
  }

  get hasSceneReflectionBindings(): boolean | undefined {
    // Native currently binds the empty capture resources. If publication is
    // added, keep the full path until the binding owner reports its live IDs.
    const assets: Partial<KernelAssetApi> = this.assets;
    return assets.sceneLighting?.setReflectionProbes ||
      assets.setReflectionProbes ||
      assets.setScenePlanarReflection ||
      'setScenePlanarReflection' in this
      ? undefined
      : false;
  }

  get textureCompressionBc(): boolean {
    return this.deviceCaps.textureCompressionBc;
  }
  get textureCompressionEtc2(): boolean {
    return this.deviceCaps.textureCompressionEtc2;
  }
  get textureCompressionAstc(): boolean {
    return this.deviceCaps.textureCompressionAstc;
  }
  timestampPeriodNanoseconds(): number | undefined {
    return this.deviceCaps.timestampPeriodNs;
  }

  get supportsR16FloatStorageLoad(): boolean {
    return (this.deviceCaps.float16StorageLoadMask & 1) !== 0;
  }

  get supportsRg16FloatStorageLoad(): boolean {
    return (this.deviceCaps.float16StorageLoadMask & 2) !== 0;
  }

  get supportsRgba16FloatStorageLoad(): boolean {
    return (this.deviceCaps.float16StorageLoadMask & 4) !== 0;
  }

  get supportsTextureAtomic64(): boolean {
    return this.deviceCaps.textureAtomic64;
  }

  get supportsUniformShadowGather(): boolean {
    return this.deviceCaps.uniformShadowGather;
  }

  get prefersSpecializedOpaquePbr(): boolean {
    return this.specializeOpaquePbr;
  }

  private refreshNativeCapabilities(): void {
    this.indirectOcclusionSupported = undefined;
    try {
      const stats = this.handle.stats?.();
      this.sceneAccelSupported = stats?.rayQuery === true;
      this.enabledShaderF16 = stats?.shaderF16 === true;
      this.deviceCaps.textureAtomic64 = stats?.textureAtomic64 === true;
      this.deviceCaps.float16StorageLoadMask = stats?.float16StorageLoadMask ?? 0;
      this.deviceCaps.textureCompressionBc = stats?.textureCompressionBc === true;
      this.deviceCaps.textureCompressionEtc2 = stats?.textureCompressionEtc2 === true;
      this.deviceCaps.textureCompressionAstc = stats?.textureCompressionAstc === true;
      this.deviceCaps.timestampPeriodNs = stats?.timestampQuery
        ? stats.timestampPeriodNs
        : undefined;
      // The GL adapter reports GL_VERSION. Only ES 3.1+ and desktop GL 4+
      // expose textureGather as a core operation.
      this.deviceCaps.uniformShadowGather =
        stats?.backendName === 'Vulkan' ||
        stats?.backendName === 'Metal' ||
        stats?.backendName === 'Dx12' ||
        (stats?.backendName === 'Gl' &&
          /^(?:OpenGL ES 3\.[12]\b|(?:OpenGL )?4\.\d)/.test(stats.adapterDriverInfo ?? ''));
      // The smaller fragment program is profitable on native Vulkan. Keep
      // the shared program on other backends until they show a net benefit.
      this.specializeOpaquePbr = this.supportsScene4Bgl && stats?.backendName === 'Vulkan';
    } catch {
      this.sceneAccelSupported = false;
      this.deviceCaps.textureAtomic64 = false;
      this.deviceCaps.float16StorageLoadMask = 0;
      this.deviceCaps.textureCompressionBc = false;
      this.deviceCaps.textureCompressionEtc2 = false;
      this.deviceCaps.textureCompressionAstc = false;
      this.deviceCaps.timestampPeriodNs = undefined;
      this.deviceCaps.uniformShadowGather = false;
      this.specializeOpaquePbr = false;
      this.enabledShaderF16 = false;
    }
  }

  recoverDevice(): Result<number, KernelError> {
    const res = this.wrap('recoverDevice', () => this.handle.recoverDevice());
    if (res.ok) {
      this.sceneRowObjectIds.length = 0;
      this.sceneObjectToRow.clear();
      this.refreshNativeCapabilities();
    }
    return res;
  }

  /**
   * Arms a native `.rhitape` v7 frame capture on the dedicated Rust `wgpu` render thread
   * and resolves automatically once the target frame(s) complete submission.
   */
  async captureRhiFrame(
    options?: NativeRhiCaptureOptions,
  ): Promise<Result<NativeRhiCaptureResult, KernelError>> {
    const armFn = this.handle.armRhiCapture;
    if (typeof armFn !== 'function' || typeof this.handle.takeRhiCapture !== 'function') {
      return kernelErr(
        'kernel-capability-unsupported',
        'NativeRenderKernel.captureRhiFrame',
        'native addon built with rhi-debug support',
        'rebuild @forgeax/engine-native-runtime with feature rhi-debug enabled',
      );
    }
    const payload: Record<string, unknown> = {
      frames: Math.max(1, Math.floor(options?.frames ?? 1)),
    };
    if (options?.outputPath !== undefined && options.outputPath.length > 0) {
      payload.outputPath = options.outputPath;
    }
    if (options?.maxResourceBytes !== undefined) {
      payload.maxResourceBytes = options.maxResourceBytes;
    }
    if (options?.byteBudget !== undefined) {
      payload.byteBudget = options.byteBudget;
    }
    if (options?.compression !== undefined) {
      payload.compression = options.compression;
    }
    const armed = this.wrap('armRhiCapture', () =>
      armFn.call(this.handle, JSON.stringify(payload)),
    );
    if (!armed.ok) return armed;
    const captureId = armed.value;
    return new Promise<Result<NativeRhiCaptureResult, KernelError>>((resolve) => {
      this.pendingRhiCaptures.set(captureId, resolve);
      this.ensureRhiCapturePolling();
    });
  }

  private ensureRhiCapturePolling(): void {
    if (this.rhiCapturePollTimer !== null || this.pendingRhiCaptures.size === 0) {
      return;
    }
    this.rhiCapturePollTimer = setTimeout(() => {
      this.rhiCapturePollTimer = null;
      this.pollPendingRhiCaptures();
      if (this.pendingRhiCaptures.size > 0) {
        this.ensureRhiCapturePolling();
      }
    }, 2);
  }

  private pollPendingRhiCaptures(): void {
    const takeFn = this.handle.takeRhiCapture;
    if (this.pendingRhiCaptures.size === 0 || typeof takeFn !== 'function') {
      return;
    }
    for (const [captureId, resolve] of Array.from(this.pendingRhiCaptures.entries())) {
      const polled = this.wrap('takeRhiCapture', () => takeFn.call(this.handle, captureId));
      if (!polled.ok) {
        this.pendingRhiCaptures.delete(captureId);
        resolve(polled);
        continue;
      }
      if (polled.value.byteLength === 0) {
        continue;
      }
      this.pendingRhiCaptures.delete(captureId);
      resolve(decodeNativeRhiCapturePayload(polled.value));
    }
    if (this.pendingRhiCaptures.size === 0 && this.rhiCapturePollTimer !== null) {
      clearTimeout(this.rhiCapturePollTimer);
      this.rhiCapturePollTimer = null;
    }
  }

  getThreadStats(): Result<NativeThreadStats, KernelError> {
    return this.wrap('getThreadStats', () => this.handle.stats());
  }

  getDynamicGiRuntimeStats(): KernelDynamicGiRuntimeStats | undefined {
    const res = this.getThreadStats();
    return res.ok ? toKernelDynamicGiRuntimeStats(res.value) : undefined;
  }

  supportsPrimitiveIndex(): boolean {
    try {
      return this.handle.supportsPrimitiveIndex?.() === true;
    } catch {
      return false;
    }
  }

  deviceLimits(): Readonly<Record<string, number>> | undefined {
    try {
      const values = this.handle.deviceLimits?.();
      if (!Array.isArray(values) || values.length === 0) return undefined;
      const names = [
        'maxTextureDimension2D',
        'maxTextureArrayLayers',
        'maxSampledTexturesPerShaderStage',
        'maxSamplersPerShaderStage',
        'maxUniformBuffersPerShaderStage',
        'maxStorageBuffersPerShaderStage',
        'maxBindGroups',
        'maxVertexAttributes',
        'maxColorAttachments',
        'maxColorAttachmentBytesPerSample',
        'maxStorageTexturesPerShaderStage',
        'maxComputeWorkgroupsPerDimension',
        'maxStorageBufferBindingSize',
        'maxBufferSize',
      ] as const;
      const limits: Record<string, number> = {};
      for (let i = 0; i < names.length; i++) {
        const name = names[i];
        const value = values[i];
        if (name !== undefined && typeof value === 'number') limits[name] = value;
      }
      return limits;
    } catch {
      return undefined;
    }
  }

  peakMeshRetiringBytes(): number | undefined {
    const s = this.getThreadStats();
    return s.ok ? (s.value.peakMeshRetiringBytes ?? 0) : undefined;
  }

  setPassLabels(labels: readonly string[]): void {
    try {
      this.handle.setPassLabels?.(labels);
    } catch {
      // Optional diagnostic labels; ignore if older native binary lacks hook.
    }
  }

  enablePassTiming(maxPasses = 256, maxFrames = 4): boolean {
    try {
      return Boolean(this.handle.enablePassTiming?.(maxPasses, maxFrames));
    } catch {
      return false;
    }
  }

  takePassTimingJson(): string {
    try {
      return this.handle.takePassTimingJson?.() ?? '';
    } catch {
      return '';
    }
  }

  /**
   * Renders a canvas with its own scene and resources on this kernel's GPU queue.
   * The frame sent to the consumer names a texture in the parent kernel.
   */
  createOffscreenCanvasTarget(
    present: (frame: NativeCanvasFrame | null) => void,
  ): NativeOffscreenCanvasTarget {
    const offscreen = new NativeRenderKernel(
      this.addon,
      2,
      undefined,
      this.handle.createOffscreen(),
    );
    // Only the device owner recovers. Child kernels keep using its negotiated capabilities.
    offscreen.deviceCaps = this.deviceCaps;
    let sourceId: TextureId | undefined;
    let imported: NativeCanvasFrame | null = null;
    let disposed = false;
    const presentCanvas = (frame: NativeCanvasFrame | null) => {
      if (disposed) return;
      const previous = imported;
      if (frame === null) {
        if (previous === null) return;
        imported = null;
        sourceId = undefined;
      } else if (previous === null || sourceId !== frame.id) {
        const id = this.handle.importOffscreenTexture(offscreen.handle, frame.id) as TextureId;
        imported = { ...frame, id };
        sourceId = frame.id;
      }
      try {
        present(imported);
      } finally {
        if (previous !== null && previous !== imported) this.assets.destroyTexture(previous.id);
      }
    };
    return {
      kernel: offscreen,
      presentCanvas,
      dispose() {
        if (disposed) return;
        try {
          presentCanvas(null);
        } finally {
          disposed = true;
          offscreen.dispose();
        }
      },
    };
  }

  get rawNativeHandle(): unknown {
    return this.handle;
  }

  dispose(): void {
    this.disposed = true;
    if (this.rhiCapturePollTimer !== null) {
      clearTimeout(this.rhiCapturePollTimer);
      this.rhiCapturePollTimer = null;
    }
    if (this.pendingRhiCaptures.size > 0) {
      for (const resolve of this.pendingRhiCaptures.values()) {
        resolve(
          kernelErr(
            'kernel-backend-runtime-error',
            'NativeRenderKernel.captureRhiFrame',
            'frame submitted before kernel disposal',
            'NativeRenderKernel was disposed while an RHI frame capture was still armed',
          ),
        );
      }
      this.pendingRhiCaptures.clear();
    }
    this.trimListeners.clear();
    this.handle.dispose();
  }
}

export function createNativeRenderKernel(
  options?: CreateNativeRenderKernelOptions,
): Result<NativeRenderKernel, KernelError> {
  const addonRes = loadNativeAddon(options?.addonPath);
  if (!addonRes.ok) return addonRes;
  try {
    return ok(
      new NativeRenderKernel(
        addonRes.value,
        options?.maxInFlight ?? 2,
        options?.window,
        undefined,
        options?.queueDisplaySubmission,
      ),
    );
  } catch (error) {
    return kernelErr(
      'kernel-capability-unsupported',
      'createNativeRenderKernel',
      'native wgpu device & render thread',
      String(error),
    );
  }
}

export interface NativeStandardSceneRendererOptions
  extends CreateNativeRenderKernelOptions,
    Omit<
      KernelStandardRendererOptions,
      'outputFormat' | 'uiOverlayAlphaMode' | 'retainForRecovery'
    > {
  readonly headless?: boolean | undefined;
  readonly uiOverlayAlphaMode?: 'premultiplied' | 'straight' | undefined;
  readonly retainForRecovery?: boolean | undefined;
}

export interface NativeStandardSceneSession {
  readonly kernel: NativeRenderKernel;
  readonly renderer: KernelStandardSceneRenderer;
  readonly headless: boolean;
  dispose(): void;
}

/**
 * Creates a `NativeRenderKernel` (dedicated Rust wgpu 30 OS render thread) paired with the unified
 * `KernelStandardSceneRenderer` configured for desktop native rendering, straight-alpha UI overlay,
 * and lossless GPU device-loss recovery.
 */
export function createNativeStandardSceneRenderer(
  options?: NativeStandardSceneRendererOptions,
): Result<NativeStandardSceneSession, KernelError> {
  const headless = options?.headless ?? options?.window === undefined;
  const kernelRes = createNativeRenderKernel({
    maxInFlight: options?.maxInFlight ?? 2,
    ...(options?.addonPath !== undefined ? { addonPath: options.addonPath } : {}),
    ...(!headless && options?.window !== undefined ? { window: options.window } : {}),
  });
  if (!kernelRes.ok) return kernelRes;
  const kernel = kernelRes.value;

  const initStatsRes = kernel.getThreadStats();
  if (!initStatsRes.ok) {
    kernel.dispose();
    return initStatsRes;
  }
  const surfaceFormat = (initStatsRes.value.surfaceFormat ?? 'bgra8unorm') as GPUTextureFormat;
  const rendererRes = KernelStandardSceneRenderer.create(kernel, {
    headless,
    outputFormat: headless ? 'rgba8unorm' : surfaceFormat,
    shadowMapSize: options?.shadowMapSize ?? 1024,
    defaultClearColor: options?.defaultClearColor ?? [0.05, 0.08, 0.14, 1],
    defaultAmbientColor: options?.defaultAmbientColor ?? [0.14, 0.17, 0.22],
    uiOverlayAlphaMode: options?.uiOverlayAlphaMode ?? 'straight',
    retainForRecovery: options?.retainForRecovery ?? true,
    ...(options?.hdrFormat !== undefined ? { hdrFormat: options.hdrFormat } : {}),
  });
  if (!rendererRes.ok) {
    kernel.dispose();
    return rendererRes;
  }
  const renderer = rendererRes.value;
  let disposed = false;
  return ok({
    kernel,
    renderer,
    headless,
    dispose() {
      if (disposed) return;
      disposed = true;
      renderer.dispose();
      kernel.dispose();
    },
  });
}

export type {
  KernelResourceKey,
  KernelStandardBloomInput,
  KernelStandardCameraInput,
  KernelStandardCustomShaderOptions,
  KernelStandardFogInput,
  KernelStandardFrameInput,
  KernelStandardIncrementalFrameInput,
  KernelStandardLightInput,
  KernelStandardMaterialInput,
  KernelStandardMeshInput,
  KernelStandardPipelineFrame,
  KernelStandardRendererOptions,
  KernelStandardRenderObjectInput,
  KernelStandardSceneStats,
  KernelStandardSkyboxInput,
  KernelStandardSkylightInput,
  KernelStandardSubmeshInput,
  KernelStandardTextureInput,
  KernelStandardWitnessFrameResult,
} from '@forgeax/engine-shader/kernel-frame';
export type { KernelError } from '../errors.js';
export {
  KernelStandardSceneRenderer,
  kernelMat4Invert,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Ortho,
  kernelMat4Perspective,
  packKernelMeshChannels,
  packKernelSkinnedMeshChannels,
};

interface SoaAttrField {
  readonly baseByte: number;
  readonly strideByte: number;
  readonly format: GPUVertexFormat;
  readonly count: number;
}

function formatComponents(fmt: GPUVertexFormat): number {
  if (fmt.endsWith('x2')) return 2;
  if (fmt.endsWith('x3')) return 3;
  if (fmt.endsWith('x4')) return 4;
  return 1;
}

function findSoaAttrField(
  streams: readonly KernelMeshVertexStreamDesc[],
  location: number,
  maxComponents: number,
): SoaAttrField | undefined {
  for (const s of streams) {
    for (const a of s.attributes) {
      if (a.shaderLocation === location) {
        return {
          baseByte: s.offset + a.offset,
          strideByte: s.arrayStride,
          format: a.format,
          count: Math.min(formatComponents(a.format), maxComponents),
        };
      }
    }
  }
  return undefined;
}

function readAttrComponent(
  view: DataView,
  byteOffset: number,
  fmt: GPUVertexFormat,
  comp: number,
): number {
  if (fmt.startsWith('float32')) return view.getFloat32(byteOffset + comp * 4, true);
  if (fmt.startsWith('uint16')) return view.getUint16(byteOffset + comp * 2, true);
  if (fmt.startsWith('uint8')) return view.getUint8(byteOffset + comp);
  if (fmt.startsWith('unorm16')) return view.getUint16(byteOffset + comp * 2, true) / 65535;
  if (fmt.startsWith('snorm16'))
    return Math.max(-1, view.getInt16(byteOffset + comp * 2, true) / 32767);
  if (fmt.startsWith('unorm8')) return view.getUint8(byteOffset + comp) / 255;
  if (fmt.startsWith('snorm8')) return Math.max(-1, view.getInt8(byteOffset + comp) / 127);
  return view.getFloat32(byteOffset + comp * 4, true);
}

function attrElemBytes(fmt: GPUVertexFormat): number {
  if (fmt.includes('16')) return 2;
  if (fmt.includes('8')) return 1;
  return 4;
}

function copySoaFieldFloats(
  view: DataView,
  byteLen: number,
  field: SoaAttrField | undefined,
  vCount: number,
  out: Float32Array,
  rowFloats: number,
  dstOffset: number,
): void {
  if (field === undefined) return;
  const n = field.count;
  const needBytes = n * attrElemBytes(field.format);
  for (let v = 0; v < vCount; v++) {
    const srcByte = field.baseByte + v * field.strideByte;
    if (srcByte + needBytes > byteLen) break;
    const dst = v * rowFloats + dstOffset;
    for (let c = 0; c < n; c++) {
      out[dst + c] = readAttrComponent(view, srcByte, field.format, c);
    }
  }
}

function applyTangentFrame32Field(
  view: DataView,
  byteLen: number,
  tfField: SoaAttrField | undefined,
  vCount: number,
  out: Float32Array,
  rowFloats: number,
): void {
  if (tfField === undefined) return;
  const decoded = new Float32Array(7);
  for (let v = 0; v < vCount; v++) {
    const srcByte = tfField.baseByte + v * tfField.strideByte;
    if (srcByte + 4 > byteLen) break;
    decodeTangentFrame32Word(view.getUint32(srcByte, true), decoded, 0);
    const d = v * rowFloats;
    out[d + 3] = decoded[0] ?? 0;
    out[d + 4] = decoded[1] ?? 1;
    out[d + 5] = decoded[2] ?? 0;
    out[d + 8] = decoded[3] ?? 1;
    out[d + 9] = decoded[4] ?? 0;
    out[d + 10] = decoded[5] ?? 0;
    out[d + 11] = decoded[6] ?? 1;
  }
}

function applySoaVertexColorFallback(
  view: DataView,
  byteLen: number,
  colField: SoaAttrField | undefined,
  vCount: number,
  out: Float32Array,
  rowFloats: number,
): void {
  if (colField === undefined) return;
  const needBytes = colField.count * attrElemBytes(colField.format);
  for (let v = 0; v < vCount; v++) {
    const dst = v * rowFloats + 8;
    if ((out[dst + 3] ?? 1) > 1.5) continue;
    const srcByte = colField.baseByte + v * colField.strideByte;
    if (srcByte + needBytes > byteLen) break;
    const r = readAttrComponent(view, srcByte, colField.format, 0);
    out[dst] = r;
    out[dst + 1] = colField.count >= 2 ? readAttrComponent(view, srcByte, colField.format, 1) : r;
    out[dst + 2] = colField.count >= 3 ? readAttrComponent(view, srcByte, colField.format, 2) : r;
    const a = colField.count >= 4 ? readAttrComponent(view, srcByte, colField.format, 3) : 1;
    out[dst + 3] = 3.0 + Math.max(0, Math.min(1, a));
  }
}

export function reinterleaveStandardMeshStreams(
  desc: KernelMeshDesc,
  vertexBytes: Uint8Array,
): { readonly cleanDesc: KernelMeshDesc; readonly interleavedBytes: Uint8Array } {
  const streams = desc.vertexStreams;
  if (streams === undefined || streams.length === 0) {
    return { cleanDesc: desc, interleavedBytes: vertexBytes };
  }
  const jointsField = findSoaAttrField(streams, 4, 4);
  const weightsField = findSoaAttrField(streams, 5, 4);
  const isSkinned =
    jointsField !== undefined ||
    weightsField !== undefined ||
    desc.vertexLayoutId === 2 ||
    desc.vertexLayoutId === 5 ||
    desc.vertexLayoutId === 6 ||
    desc.vertexLayoutId === 9;
  const rowFloats = isSkinned ? 20 : 12;
  const vCount = Math.max(0, desc.vertexCount | 0);
  const out = new Float32Array(vCount * rowFloats);
  for (let v = 0; v < vCount; v++) {
    const d = v * rowFloats;
    out[d + 4] = 1;
    out[d + 8] = 1;
    out[d + 11] = 1;
    if (isSkinned) out[d + 16] = 1;
  }
  const view = new DataView(vertexBytes.buffer, vertexBytes.byteOffset, vertexBytes.byteLength);
  const byteLen = vertexBytes.byteLength;
  copySoaFieldFloats(view, byteLen, findSoaAttrField(streams, 0, 3), vCount, out, rowFloats, 0);
  applyTangentFrame32Field(view, byteLen, findSoaAttrField(streams, 14, 1), vCount, out, rowFloats);
  copySoaFieldFloats(view, byteLen, findSoaAttrField(streams, 1, 3), vCount, out, rowFloats, 3);
  copySoaFieldFloats(view, byteLen, findSoaAttrField(streams, 2, 2), vCount, out, rowFloats, 6);
  copySoaFieldFloats(view, byteLen, findSoaAttrField(streams, 3, 4), vCount, out, rowFloats, 8);
  if (isSkinned) {
    copySoaFieldFloats(view, byteLen, jointsField, vCount, out, rowFloats, 12);
    copySoaFieldFloats(view, byteLen, weightsField, vCount, out, rowFloats, 16);
  }
  applySoaVertexColorFallback(
    view,
    byteLen,
    findSoaAttrField(streams, 13, 4),
    vCount,
    out,
    rowFloats,
  );
  const { vertexStreams: _omitted, ...rest } = desc;
  return {
    cleanDesc: { ...rest, vertexLayoutId: isSkinned ? 2 : 1 },
    interleavedBytes: new Uint8Array(out.buffer),
  };
}
