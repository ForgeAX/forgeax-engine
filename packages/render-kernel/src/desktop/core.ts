import {
  createCabiNativeAddon,
  getGlobalForgeaxNative,
  type NativeExtensionRegistry,
} from '@forgeax/engine-native-runtime/cabi';
// Opt-in Node-API native Rust wgpu 30 dedicated OS render thread backend for @forgeax/engine-render-kernel.
// Keeps the main `@forgeax/engine-render-kernel` entrypoint 100% browser-portable while enabling
// off-main-thread culling, pass planning, and native Metal/DX12/Vulkan command encoding in Node hosts.

import { FrameRecorder } from '../command-stream.js';
import type {
  FrameSubmitReceipt,
  KernelBackendKind,
  KernelCullParams,
  KernelCullSummary,
  KernelMeshDesc,
  KernelMeshVertexStreamDesc,
  KernelOwnedAssetApi,
} from '../contract.js';
import { isByteDynamicSource } from '../dynamic-texture.js';
import { type KernelError, kernelErr, ok, type Result } from '../errors.js';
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
  kernelMat4Invert,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Ortho,
  kernelMat4Perspective,
  packKernelMeshChannels,
  packKernelSkinnedMeshChannels,
} from '../pipeline/math.js';
import { KernelStandardSceneRenderer } from '../pipeline/standard-renderer.js';
import type { KernelStandardRendererOptions } from '../pipeline/types.js';
import { SceneDeltaWriter } from '../scene-delta.js';
import type { NativeVideoDecoder } from './video.js';
import type { NativeDrawableSize } from './viewport.js';

export {
  createNativeWindowPointerLock,
  dispatchNativeWindowUiInput,
  type NativeWindowUiInput,
} from './ui-input.js';
export { type NativeVideoDecoder, NativeVideoLayer } from './video.js';
export { type NativeDrawableSize, type NativeViewport, resolveNativeViewport } from './viewport.js';

export interface NativeReadbackTexture {
  readonly width: number;
  readonly height: number;
  readonly pixels: Uint8Array;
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
  readonly dirtyRowsUploaded: number;
  readonly dirtyRangeWrites: number;
  readonly materialUploads: number;
  readonly surfacePresents: number;
  readonly gpuMemoryBytes: number;
  readonly poolMemoryBytes: number;
  readonly deviceGeneration: number;
  readonly recoveryCount: number;
  readonly surfaceFormat?: string;
  readonly adapterName: string;
  readonly backendName: string;
  readonly textureCompressionBc?: boolean;
  readonly textureCompressionEtc2?: boolean;
  readonly textureCompressionAstc?: boolean;
  readonly maxTextureArrayLayers?: number;
  readonly rayQuery?: boolean;
  readonly maxBlasPrimitiveCount?: number;
  readonly maxBlasGeometryCount?: number;
  readonly maxTlasInstanceCount?: number;
  readonly rtBlasCount?: number;
  readonly rtCompactedBlasCount?: number;
  readonly rtTlasInstanceCount?: number;
  readonly rtTriangleCount?: number;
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
  ): boolean;
  destroyDynamicTexture(id: number): void;
  createBuffer(descJson: string, initialBytes?: Uint8Array): number;
  writeBuffer(id: number, offset: number, bytes: Uint8Array): void;
  destroyBuffer(id: number): void;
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
  supportsScene4Bgl?(): boolean;
  supportsForwardExtras?(): boolean;
  supportsExtendedLighting?(): boolean;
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
  submitPipelinedFrameAsync(
    frameId: number,
    width: number,
    height: number,
    deltaBytes: Uint8Array | null,
    cullsJson: string,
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
  stats(): NativeThreadStats;
  dispose(): void;
}

export interface NativeAddonModule {
  nativeKernelVersion(): string;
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
  /** Optional explicit path to a prebuilt/relocated `forgeax-native.<platform>-<arch>.node` binary. */
  readonly addonPath?: string;
}

export interface NativeFrameReceipt extends FrameSubmitReceipt {
  readonly executedPasses: number;
  readonly planUs: number;
  readonly encodeSubmitUs: number;
}

export interface NativeKernelAssetApi extends KernelOwnedAssetApi {}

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
export class NativeRenderKernel {
  readonly backendKind: KernelBackendKind = 'rust-wgpu-native';
  readonly mode = 'native' as const;
  readonly supportsCompute: boolean;
  readonly supportsScene4Bgl: boolean;
  readonly supportsForwardExtras: boolean;
  readonly supportsExtendedLighting: boolean;
  private sceneAccelSupported: boolean;
  readonly version: string;
  readonly assets: NativeKernelAssetApi;

  private readonly handle: NativeAddonHandle;
  private readonly deltaWriter = new SceneDeltaWriter();
  private readonly recorder = new FrameRecorder();
  private readonly camScratch = new Float32Array(3);
  private readonly trimListeners = new Set<() => void>();
  private trimmingPool = false;
  private pendingFrameId = 0;
  private pendingWidth = 1;
  private pendingHeight = 1;

  constructor(
    private readonly addon: NativeAddonModule,
    maxInFlight = 2,
    window?: NativeWindowOptions,
    handle?: NativeAddonHandle,
  ) {
    this.version = addon.nativeKernelVersion();
    this.handle =
      handle ??
      new addon.NativeRenderKernelHandle(
        maxInFlight,
        window !== undefined ? JSON.stringify(window) : null,
      );
    this.supportsScene4Bgl = this.handle.supportsScene4Bgl?.() ?? true;
    this.supportsCompute = this.handle.supportsCompute?.() ?? this.supportsScene4Bgl;
    this.supportsForwardExtras = this.handle.supportsForwardExtras?.() ?? this.supportsScene4Bgl;
    this.supportsExtendedLighting = this.handle.supportsExtendedLighting?.() ?? false;
    this.sceneAccelSupported = this.readNativeSceneAccelSupport();
    const updateMeshVertices = this.handle.updateMeshVertices?.bind(this.handle);
    const updateMeshIndices = this.handle.updateMeshIndices?.bind(this.handle);
    const updateMeshSubmeshes = this.handle.updateMeshSubmeshes?.bind(this.handle);
    const updateMaterialParams = this.handle.updateMaterialParams?.bind(this.handle);
    const setSkinJoints = this.handle.setSkinJoints?.bind(this.handle);
    const uploadVisibleSurfaceData = this.handle.uploadVisibleSurfaceData?.bind(this.handle);
    this.assets = {
      supportsSplitVertexStreams: false,
      createMesh: (desc, vertexBytes, indexBytes) => {
        const { cleanDesc, interleavedBytes } = reinterleaveStandardMeshStreams(desc, vertexBytes);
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
      createTexture: (desc, initialBytes) =>
        this.wrap(
          'createTexture',
          () => this.handle.createTexture(JSON.stringify(desc), initialBytes) as TextureId,
        ),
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
      createSampler: (desc) =>
        this.wrap(
          'createSampler',
          () => this.handle.createSampler(JSON.stringify(desc)) as SamplerId,
        ),
      destroySampler: (id) => this.wrap('destroySampler', () => this.handle.destroySampler(id)),
      registerShaderProgram: (desc) => {
        const noColorTargets =
          (desc.colorFormats !== undefined || desc.colorTargets !== undefined) &&
          (desc.colorFormats?.length ?? 0) === 0 &&
          (desc.colorTargets?.length ?? 0) === 0;
        const payload = noColorTargets ? { ...desc, noColorTargets: true } : desc;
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
    return this.wrap('commitSceneDelta', () => this.handle.commitSceneDelta(writer.finish()));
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

  submitFrame(recorder: FrameRecorder): Result<NativeFrameReceipt, KernelError> {
    return this.wrap('submitFrame', () => {
      const r = this.handle.submitFrameSync(recorder.commandSlice, recorder.uniformDataSlice);
      return {
        frameId: r.frameId,
        sceneRevision: r.sceneRevision,
        status: r.pendingPipelineCount > 0 ? 'pending-pipelines' : 'ready',
        submittedPassCount: r.submittedPassCount,
        mergedPassCount: r.mergedPassCount,
        submittedDrawCount: r.submittedDrawCount,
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
    });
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
    const cullsJson =
      options?.culls === undefined || options.culls.length === 0
        ? '[]'
        : JSON.stringify(
            options.culls.map((c) => ({
              viewProj: Array.from(c.viewProj),
              cameraPos: c.cameraPos,
              layerMask: c.layerMask ?? 0xffff_ffff,
              flags: c.flags ?? 0,
              lodBias: c.lodBias ?? 0,
            })),
          );
    return this.wrap('submitPipelinedFrameAsync', () =>
      this.handle.submitPipelinedFrameAsync(
        this.pendingFrameId,
        this.pendingWidth,
        this.pendingHeight,
        deltaBytes,
        cullsJson,
        recorder.commandSlice,
        recorder.uniformDataSlice,
      ),
    );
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

  private readNativeSceneAccelSupport(): boolean {
    try {
      return this.handle.stats?.()?.rayQuery === true;
    } catch {
      return false;
    }
  }

  recoverDevice(): Result<number, KernelError> {
    const res = this.wrap('recoverDevice', () => this.handle.recoverDevice());
    if (res.ok) {
      this.sceneAccelSupported = this.readNativeSceneAccelSupport();
    }
    return res;
  }

  getThreadStats(): Result<NativeThreadStats, KernelError> {
    return this.wrap('getThreadStats', () => this.handle.stats());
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
    return ok(new NativeRenderKernel(addonRes.value, options?.maxInFlight ?? 2, options?.window));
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

export type { KernelError } from '../errors.js';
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
} from '../pipeline/types.js';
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
  readonly count: number;
}

function findSoaAttrField(
  streams: readonly KernelMeshVertexStreamDesc[],
  location: number,
  maxComponents: number,
): SoaAttrField | undefined {
  for (const s of streams) {
    for (const a of s.attributes) {
      if (a.shaderLocation === location) {
        const comp = a.format === 'float32x2' ? 2 : a.format === 'float32x3' ? 3 : 4;
        return {
          baseByte: s.offset + a.offset,
          strideByte: s.arrayStride,
          count: Math.min(comp, maxComponents),
        };
      }
    }
  }
  return undefined;
}

function copySoaFieldFloats(
  view: DataView,
  byteLen: number,
  field: SoaAttrField | undefined,
  vCount: number,
  out: Float32Array,
  dstOffset: number,
): void {
  if (field === undefined) return;
  const n = field.count;
  for (let v = 0; v < vCount; v++) {
    const srcByte = field.baseByte + v * field.strideByte;
    if (srcByte + n * 4 > byteLen) break;
    const dst = v * 12 + dstOffset;
    for (let c = 0; c < n; c++) {
      out[dst + c] = view.getFloat32(srcByte + c * 4, true);
    }
  }
}

function applySoaVertexColorFallback(
  view: DataView,
  byteLen: number,
  colField: SoaAttrField | undefined,
  vCount: number,
  out: Float32Array,
): void {
  if (colField === undefined) return;
  for (let v = 0; v < vCount; v++) {
    const dst = v * 12 + 8;
    if ((out[dst + 3] ?? 1) > 1.5) continue;
    const srcByte = colField.baseByte + v * colField.strideByte;
    if (srcByte + colField.count * 4 > byteLen) break;
    const r = view.getFloat32(srcByte, true);
    out[dst] = r;
    out[dst + 1] = colField.count >= 2 ? view.getFloat32(srcByte + 4, true) : r;
    out[dst + 2] = colField.count >= 3 ? view.getFloat32(srcByte + 8, true) : r;
    const a = colField.count >= 4 ? view.getFloat32(srcByte + 12, true) : 1;
    out[dst + 3] = 3.0 + Math.max(0, Math.min(1, a));
  }
}

/**
 * Re-interleaves split SOA static mesh streams back into standard 48B `[pos(3f), norm(3f), uv(2f), tan(4f)]`
 * layout when a pre-split `MeshAsset` reaches `NativeRenderKernel.assets.createMesh` directly, ensuring both
 * native rasterization and `SceneAccelerationState` HWRT BLAS builders read valid 48B vertices.
 */
export function reinterleaveStandardMeshStreams(
  desc: KernelMeshDesc,
  vertexBytes: Uint8Array,
): { readonly cleanDesc: KernelMeshDesc; readonly interleavedBytes: Uint8Array } {
  const streams = desc.vertexStreams;
  if (desc.vertexLayoutId !== 1 || streams === undefined || streams.length === 0) {
    return { cleanDesc: desc, interleavedBytes: vertexBytes };
  }
  const vCount = Math.max(0, desc.vertexCount | 0);
  const out = new Float32Array(vCount * 12);
  for (let v = 0; v < vCount; v++) {
    const d = v * 12;
    out[d + 4] = 1;
    out[d + 8] = 1;
    out[d + 11] = 1;
  }
  const view = new DataView(vertexBytes.buffer, vertexBytes.byteOffset, vertexBytes.byteLength);
  const byteLen = vertexBytes.byteLength;
  copySoaFieldFloats(view, byteLen, findSoaAttrField(streams, 0, 3), vCount, out, 0);
  copySoaFieldFloats(view, byteLen, findSoaAttrField(streams, 1, 3), vCount, out, 3);
  copySoaFieldFloats(view, byteLen, findSoaAttrField(streams, 2, 2), vCount, out, 6);
  copySoaFieldFloats(view, byteLen, findSoaAttrField(streams, 3, 4), vCount, out, 8);
  applySoaVertexColorFallback(view, byteLen, findSoaAttrField(streams, 13, 4), vCount, out);
  const { vertexStreams: _omitted, ...cleanDesc } = desc;
  return { cleanDesc, interleavedBytes: new Uint8Array(out.buffer) };
}
