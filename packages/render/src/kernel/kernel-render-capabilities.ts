// Backend capability resolution, texture format mapping, feature diagnostics assembly,
// and device-owning canvas bootstrap helpers for `KernelRenderHost`.

import {
  type KernelError,
  type KernelGpuDeviceObserver,
  type KernelStandardSceneRenderer,
  type KernelSubmitFault,
  kernelErr,
  ok,
  type RenderKernelExecutionTarget,
  type Result,
  TEXTURE_FORMAT_BGRA8_UNORM,
  TEXTURE_FORMAT_BGRA8_UNORM_SRGB,
  TEXTURE_FORMAT_DEPTH24_PLUS,
  TEXTURE_FORMAT_DEPTH24_PLUS_STENCIL8,
  TEXTURE_FORMAT_DEPTH32_FLOAT,
  TEXTURE_FORMAT_R8_UNORM,
  TEXTURE_FORMAT_R16_FLOAT,
  TEXTURE_FORMAT_R32_FLOAT,
  TEXTURE_FORMAT_RG8_UNORM,
  TEXTURE_FORMAT_RG11B10_UFLOAT,
  TEXTURE_FORMAT_RG16_FLOAT,
  TEXTURE_FORMAT_RG32_FLOAT,
  TEXTURE_FORMAT_RGB10A2_UNORM,
  TEXTURE_FORMAT_RGBA8_UNORM,
  TEXTURE_FORMAT_RGBA8_UNORM_SRGB,
  TEXTURE_FORMAT_RGBA16_FLOAT,
  TEXTURE_FORMAT_RGBA32_FLOAT,
  type TextureFormatCode,
  type WasmWgpuKernelCanvas,
  type WasmWgpuKernelModule,
  WasmWgpuRenderKernel,
} from '@forgeax/engine-render-kernel';
import type { RhiCaps, RhiRayQueryCaps } from '@forgeax/engine-rhi';

const CLOUD_FEATURE_IDENTITY = 'kernel.cloud-layer';

import type { RenderFeatureDiagnostics } from '../features/types';
import { type GiDiagnostics, LUMEN_HWRT_FEATURE_IDENTITY } from '../inspection-types';
import { WATER_FLUID_FEATURE_IDENTITY } from '../water/fluid-kernel-feature';
import { WATER_OCEAN_FEATURE_IDENTITY } from '../water/ocean-fft-kernel-feature';
import { WATER_INFO_FEATURE_IDENTITY } from '../water/water-info-publication-work';
import type { SubsystemsSyncStatus } from './ecs-subsystems-sync';
import type { WaterFluidSyncStatus } from './ecs-water-fluid-sync';
import type { WaterInfoSyncStatus } from './ecs-water-info-sync';
import type { WaterOceanSyncStatus } from './ecs-water-ocean-sync';
import type { AdaptedRenderFeatureRuntime } from './feature-bridge';

const GPU_TO_KERNEL_TEXTURE_FORMAT: Readonly<Record<string, TextureFormatCode>> = {
  rgba8unorm: TEXTURE_FORMAT_RGBA8_UNORM,
  'rgba8unorm-srgb': TEXTURE_FORMAT_RGBA8_UNORM_SRGB,
  bgra8unorm: TEXTURE_FORMAT_BGRA8_UNORM,
  'bgra8unorm-srgb': TEXTURE_FORMAT_BGRA8_UNORM_SRGB,
  rgba16float: TEXTURE_FORMAT_RGBA16_FLOAT,
  rgba32float: TEXTURE_FORMAT_RGBA32_FLOAT,
  rg11b10ufloat: TEXTURE_FORMAT_RG11B10_UFLOAT,
  rgb10a2unorm: TEXTURE_FORMAT_RGB10A2_UNORM,
  r8unorm: TEXTURE_FORMAT_R8_UNORM,
  rg8unorm: TEXTURE_FORMAT_RG8_UNORM,
  r16float: TEXTURE_FORMAT_R16_FLOAT,
  rg16float: TEXTURE_FORMAT_RG16_FLOAT,
  r32float: TEXTURE_FORMAT_R32_FLOAT,
  rg32float: TEXTURE_FORMAT_RG32_FLOAT,
  depth24plus: TEXTURE_FORMAT_DEPTH24_PLUS,
  'depth24plus-stencil8': TEXTURE_FORMAT_DEPTH24_PLUS_STENCIL8,
  depth32float: TEXTURE_FORMAT_DEPTH32_FLOAT,
};

export function resolveKernelTextureFormat(format: TextureFormatCode | string): TextureFormatCode {
  if (typeof format === 'number') return format;
  return GPU_TO_KERNEL_TEXTURE_FORMAT[format] ?? TEXTURE_FORMAT_RGBA8_UNORM;
}

export interface KernelCapabilities {
  readonly supportsCompute: boolean;
  readonly supportsStorageBuffer: boolean;
  readonly supportsForwardExtras: boolean;
  readonly supportsExtendedLighting: boolean;
  readonly supportsIndirectDrawing: boolean;
  readonly supportsHdrColorTargets: boolean;
  readonly supportsRg11b10ufloatRenderable: boolean;
  readonly supportsDepth32FloatStencil8: boolean;
  readonly supportsSceneAccel: boolean;
  readonly backendKind: 'webgpu' | 'wgpu-native' | 'wgpu-webgl2';
  readonly deviceLimits: Readonly<Record<string, number>> | undefined;
  readonly rhiCaps: RhiCaps;
}

interface RawKernelCapabilityProbe {
  readonly backendKind?: string;
  readonly supportsCompute?: boolean | (() => boolean);
  readonly supportsForwardExtras?: boolean | (() => boolean);
  readonly supportsExtendedLighting?: boolean | (() => boolean);
  readonly supportsHdrColorTargets?: boolean | (() => boolean);
  readonly supportsDepth32FloatStencil8?: boolean | (() => boolean);
  readonly supportsRg11b10ufloatRenderable?: boolean | (() => boolean);
  readonly supportsIndirectFirstInstance?: boolean | (() => boolean);
  readonly supportsSceneAccel?: boolean | (() => boolean);
  readonly deviceLimits?: () => Readonly<Record<string, number>> | undefined;
}

function readKernelCapabilityFlag(
  rawKernel: RawKernelCapabilityProbe,
  v: boolean | (() => boolean) | undefined,
  fallback: boolean,
): boolean {
  if (typeof v === 'function') return v.call(rawKernel) === true;
  return typeof v === 'boolean' ? v : fallback;
}

function resolveKernelRayQueryCaps(
  backendKind: 'webgpu' | 'wgpu-native' | 'wgpu-webgl2',
  supportsSceneAccel: boolean,
  deviceLimits: Readonly<Record<string, number>> | undefined,
): RhiRayQueryCaps {
  if (backendKind !== 'wgpu-native') {
    return { supported: false, reason: 'backend-has-no-ray-query' };
  }
  if (!supportsSceneAccel) {
    return { supported: false, reason: 'adapter-lacks-feature' };
  }
  return {
    supported: true,
    maxBlasGeometryCount: deviceLimits?.maxBlasGeometryCount ?? 0,
    maxBlasPrimitiveCount: deviceLimits?.maxBlasPrimitiveCount ?? 0,
    maxTlasInstanceCount: deviceLimits?.maxTlasInstanceCount ?? 0,
    maxAccelerationStructuresPerShaderStage:
      deviceLimits?.maxAccelerationStructuresPerShaderStage ?? 0,
  };
}

export function resolveKernelCapabilities(
  kernel: RenderKernelExecutionTarget,
  renderer: Pick<
    KernelStandardSceneRenderer,
    'supportsScene4Bgl' | 'supportsCompute' | 'supportsForwardExtras' | 'supportsExtendedLighting'
  >,
  hdrFormat: GPUTextureFormat,
): KernelCapabilities {
  const rawKernel = kernel as unknown as RawKernelCapabilityProbe;
  const supportsStorageBuffer = renderer.supportsScene4Bgl;
  const supportsCompute = renderer.supportsCompute;
  const supportsForwardExtras = renderer.supportsForwardExtras;
  const supportsExtendedLighting = renderer.supportsExtendedLighting;
  const supportsHdrColorTargets = readKernelCapabilityFlag(
    rawKernel,
    rawKernel.supportsHdrColorTargets,
    hdrFormat === 'rgba16float' || supportsStorageBuffer,
  );
  const supportsDepth32FloatStencil8 = readKernelCapabilityFlag(
    rawKernel,
    rawKernel.supportsDepth32FloatStencil8,
    false,
  );
  const supportsRg11b10ufloatRenderable = readKernelCapabilityFlag(
    rawKernel,
    rawKernel.supportsRg11b10ufloatRenderable,
    false,
  );
  const supportsFirstInstanceIndirect = readKernelCapabilityFlag(
    rawKernel,
    rawKernel.supportsIndirectFirstInstance,
    false,
  );
  const supportsSceneAccel = readKernelCapabilityFlag(
    rawKernel,
    rawKernel.supportsSceneAccel,
    false,
  );
  const supportsIndirectDrawing = supportsStorageBuffer;
  const backendKind: 'webgpu' | 'wgpu-native' | 'wgpu-webgl2' =
    rawKernel.backendKind === 'rust-wgpu-native'
      ? 'wgpu-native'
      : supportsStorageBuffer
        ? 'webgpu'
        : 'wgpu-webgl2';
  const deviceLimits =
    typeof rawKernel.deviceLimits === 'function' ? rawKernel.deviceLimits() : undefined;
  const maxColorAttachments = deviceLimits?.maxColorAttachments ?? (supportsStorageBuffer ? 8 : 4);
  const rayQuery = resolveKernelRayQueryCaps(backendKind, supportsSceneAccel, deviceLimits);
  const rhiCaps: RhiCaps = {
    backendKind,
    compute: supportsCompute,
    storageBuffer: supportsStorageBuffer,
    storageTexture: supportsCompute,
    depthTextureLoad: supportsStorageBuffer,
    indirectDrawing: supportsIndirectDrawing,
    firstInstanceIndirect: supportsFirstInstanceIndirect,
    multiDrawIndirect: false,
    pushConstants: false,
    textureBindingArray: false,
    samplerAliasing: true,
    timestampQuery: false,
    timestampPeriodNanoseconds: null,
    float32Filterable: false,
    textureImport: false,
    externalTexture: false,
    rgba16floatRenderable: supportsHdrColorTargets,
    rgba32floatRenderable: supportsHdrColorTargets,
    rg16floatRenderable: supportsHdrColorTargets,
    rg11b10ufloatRenderable: supportsRg11b10ufloatRenderable,
    maxColorAttachments,
    textureCompressionBc: false,
    textureCompressionEtc2: false,
    textureCompressionAstc: false,
    rayQuery,
  };
  return {
    supportsCompute,
    supportsStorageBuffer,
    supportsForwardExtras,
    supportsExtendedLighting,
    supportsIndirectDrawing,
    supportsHdrColorTargets,
    supportsRg11b10ufloatRenderable,
    supportsDepth32FloatStencil8,
    supportsSceneAccel,
    backendKind,
    deviceLimits,
    rhiCaps,
  };
}

export interface KernelFeatureDiagnosticsInput {
  readonly fluid: WaterFluidSyncStatus;
  readonly ocean: WaterOceanSyncStatus;
  readonly info: WaterInfoSyncStatus;
  readonly cloud: SubsystemsSyncStatus['volumetricCloud'];
  readonly gi: GiDiagnostics;
  readonly adaptedFeatures: Iterable<AdaptedRenderFeatureRuntime>;
}

export function buildKernelFeatureDiagnostics(
  input: KernelFeatureDiagnosticsInput,
): readonly RenderFeatureDiagnostics[] & { readonly gi: GiDiagnostics } {
  const { fluid, ocean, info, cloud, gi, adaptedFeatures } = input;
  const out: RenderFeatureDiagnostics[] = [
    {
      identity: WATER_FLUID_FEATURE_IDENTITY,
      order: 0,
      status: fluid.active ? 'active' : fluid.issues.length > 0 ? 'failed' : 'disabled',
      latestError: undefined,
      inspection: fluid,
    },
    {
      identity: WATER_OCEAN_FEATURE_IDENTITY,
      order: 1,
      status: ocean.active ? 'active' : ocean.issues.length > 0 ? 'failed' : 'disabled',
      latestError: undefined,
      inspection: ocean,
    },
    {
      identity: WATER_INFO_FEATURE_IDENTITY,
      order: 2,
      status: info.active
        ? 'active'
        : info.issues.some((issue) => issue.kind !== 'source-retry')
          ? 'failed'
          : 'disabled',
      latestError: undefined,
      inspection: info,
    },
    {
      // The layer's medium, trace facts and, when it cannot render, the reason.
      identity: CLOUD_FEATURE_IDENTITY,
      order: 3,
      status: cloud.active ? 'active' : cloud.issue !== undefined ? 'failed' : 'disabled',
      latestError: undefined,
      inspection: cloud,
    },
    {
      identity: LUMEN_HWRT_FEATURE_IDENTITY,
      order: 4,
      status: gi.active
        ? 'active'
        : gi.fallbackReason === 'feature-init-failed'
          ? 'failed'
          : 'disabled',
      latestError: undefined,
      inspection: gi,
    },
  ];
  let order = out.length;
  for (const adapted of adaptedFeatures) {
    out.push(adapted.getDiagnostics(order++));
  }
  Object.defineProperty(out, 'gi', {
    value: gi,
    enumerable: false,
    configurable: false,
    writable: false,
  });
  return Object.freeze(out) as readonly RenderFeatureDiagnostics[] & {
    readonly gi: GiDiagnostics;
  };
}

export interface OwnedKernelRenderHostLike<THost extends { dispose(): void }> {
  readonly host: THost;
  readonly kernel: WasmWgpuRenderKernel;
  /** The format of the surface a device-owning kernel presents to. */
  readonly surfaceFormat?: GPUTextureFormat | undefined;
  /** Settles when a device-owning kernel loses its device. */
  readonly deviceLost?: Promise<{ readonly reason: string; readonly message: string }> | undefined;
  /** See `WasmWgpuRenderKernel.onDeviceError`. */
  readonly onDeviceError?: ((listener: (message: string) => void) => () => void) | undefined;
  /** Starts GPU pass timing on a device-owning kernel; false without timestamp queries. */
  readonly enablePassTiming?:
    | ((maxPassesPerFrame: number, maxFramesInFlight: number) => boolean)
    | undefined;
  /** Limits of the device a device-owning kernel created, keyed by their WebGPU names. */
  readonly deviceLimits?: Readonly<Record<string, number>> | undefined;
  /** Nanoseconds per timestamp tick of a device-owning kernel, when it can time passes. */
  readonly timestampPeriodNanoseconds?: number | undefined;
  /** The pass timings of the frame a device-owning kernel submitted last. */
  readonly takeFrameTiming?:
    | (() => ReturnType<WasmWgpuRenderKernel['takeFrameTiming']>)
    | undefined;
  /** The kernel's call journal up to the last submitted frame, when it was created with a budget. */
  readonly captureKernelJournal?:
    | (() => ReturnType<WasmWgpuRenderKernel['captureJournal']>)
    | undefined;
  /** Presents a device-owning kernel's surface in a colour space; the value is whether it applied. */
  readonly setSurfaceColorSpace?:
    | ((colorSpace: 'srgb' | 'display-p3') => Result<boolean, KernelError>)
    | undefined;
  dispose(): void;
}

export interface CanvasKernelBootstrapOptions {
  /** The initialized `@forgeax/engine-wgpu-wasm` module that contains the kernel. */
  readonly wgpuWasmModule: WasmWgpuKernelModule;
  /** The browser GPU implementation the kernel creates its device on. */
  readonly backend: 'webgpu' | 'webgl2';
  /** Observes the device the kernel creates; a frame recorder attaches here. */
  readonly gpuDeviceObserver?: KernelGpuDeviceObserver | undefined;
  /** See `WasmWgpuRenderKernel.createForCanvas`. */
  readonly submitFault?: (() => KernelSubmitFault | undefined) | undefined;
  /** How the page composites the canvas; `'opaque'` when omitted. */
  readonly surfaceAlphaMode?: 'opaque' | 'premultiplied' | undefined;
  /**
   * A presentation target the kernel cannot bind itself; see
   * `WasmWgpuRenderKernel.createForCanvas`. Pass `null` as the canvas with it.
   */
  readonly hostSurface?: ((device: GPUDevice) => () => GPUTexture | null | undefined) | undefined;
  /** See `WasmWgpuRenderKernel.createForCanvas`. */
  readonly journalBudgetBytes?: number | undefined;
  /** See `WasmWgpuRenderKernel.createForCanvas`. */
  readonly captureTwin?: boolean | undefined;
  readonly hdrFormat?: GPUTextureFormat | undefined;
}

export async function bootstrapOwnedCanvasKernelHost<
  THost extends { dispose(): void },
  TOptions extends CanvasKernelBootstrapOptions,
>(
  canvas: WasmWgpuKernelCanvas | null,
  options: TOptions,
  createHost: (
    kernel: WasmWgpuRenderKernel,
    hostOptions: TOptions & {
      readonly headless: boolean;
      readonly outputFormat?: GPUTextureFormat | undefined;
      readonly hdrFormat?: GPUTextureFormat | undefined;
    },
  ) => Result<THost, KernelError>,
): Promise<Result<OwnedKernelRenderHostLike<THost>, KernelError>> {
  let kernel: WasmWgpuRenderKernel;
  try {
    kernel = await WasmWgpuRenderKernel.createForCanvas(
      options.wgpuWasmModule,
      canvas,
      options.backend,
      {
        ...(options.gpuDeviceObserver === undefined
          ? {}
          : { gpuDeviceObserver: options.gpuDeviceObserver }),
        ...(options.submitFault === undefined ? {} : { submitFault: options.submitFault }),
        ...(options.surfaceAlphaMode === undefined
          ? {}
          : { surfaceAlphaMode: options.surfaceAlphaMode }),
        ...(options.hostSurface === undefined ? {} : { hostSurface: options.hostSurface }),
        ...(options.journalBudgetBytes === undefined
          ? {}
          : { journalBudgetBytes: options.journalBudgetBytes }),
        ...(options.captureTwin === undefined ? {} : { captureTwin: options.captureTwin }),
      },
    );
  } catch (cause) {
    return kernelErr(
      'kernel-surface-unavailable',
      'createKernelRenderHostForCanvas',
      canvas === null
        ? `a headless ${options.backend} device`
        : `a ${options.backend} device for the canvas`,
      cause instanceof Error ? cause.message : String(cause),
    );
  }
  const outputFormat = kernel.surfaceFormat();
  const hostRes = createHost(kernel, {
    ...options,
    headless: canvas === null && options.hostSurface === undefined,
    ...(outputFormat === undefined ? {} : { outputFormat }),
    ...(options.hdrFormat === undefined && kernel.supportsHdrColorTargets()
      ? { hdrFormat: 'rgba16float' as const }
      : {}),
  });
  if (!hostRes.ok) {
    kernel.dispose();
    return hostRes;
  }
  let disposed = false;
  return ok({
    host: hostRes.value,
    kernel,
    surfaceFormat: outputFormat,
    deviceLost: kernel.deviceLost,
    onDeviceError: (listener) => kernel.onDeviceError(listener),
    setSurfaceColorSpace: (colorSpace) => kernel.setSurfaceColorSpace(colorSpace),
    enablePassTiming: (maxPasses, maxFrames) => kernel.enablePassTiming(maxPasses, maxFrames),
    deviceLimits: kernel.deviceLimits(),
    timestampPeriodNanoseconds: kernel.timestampPeriodNanoseconds(),
    takeFrameTiming: () => kernel.takeFrameTiming(),
    captureKernelJournal: () => kernel.captureJournal(),
    dispose() {
      if (disposed) return;
      disposed = true;
      hostRes.value.dispose();
      kernel.dispose();
    },
  });
}
