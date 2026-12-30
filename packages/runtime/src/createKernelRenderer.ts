// Unified RenderKernel runtime renderer entry point (`createKernelRenderer`).
// Selects WebGPU (with automatic WebGL2 WASM fallback) via Runtime's backend policy,
// wires browser/canvas swapchain presentation + AssetRegistry with default decoders,
// and exposes a single-authority `KernelRenderHost` for ECS scenes without touching
// legacy `packages/render/src/world/*` or `packages/render-graph`.

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import type { World } from '@forgeax/engine-ecs';
import {
  appliedOutputColorSpace,
  type GpuPassTimingError,
  type OutputColorSpace,
  type OutputColorSpaceFallbackObservation,
  type OutputColorSpaceReport,
  type RendererOptions,
  type StandardGiProfile,
} from '@forgeax/engine-render';
import { EngineEnvironmentError } from '@forgeax/engine-render/internal/backend-contract';
import {
  createKernelRenderHost,
  type KernelRenderHost,
  type KernelRenderHostOptions,
  type KernelRenderWorldOptions,
} from '@forgeax/engine-render/kernel';
import type { AssetDecoderContributionRef, TextureFormat } from '@forgeax/engine-types';
import { err, ok, type Result } from '@forgeax/engine-types';
import type { RhiCanvasTarget, RhiCaps } from '@forgeax/engine-types/internal/rhi';
import { RhiError } from '@forgeax/engine-types/internal/rhi';
import type { RendererBackendKind } from './backend-selection';
import { installAssetDecoderContributions } from './install-asset-decoders';
import { createKernelRenderHostForCanvas, type OwnedKernelRenderHost } from './kernel-canvas-host';
import {
  isSoftwareAdapterInfo,
  type KernelAdapterInfo,
  type KernelBackendDecision,
  type KernelDeviceBackend,
  type KernelRequestedBackend,
  loadKernelWasmModule,
  mayRetryKernelOnWebGl2,
  readWebGpuAdapterInfo,
  resolveKernelDeviceBackend,
  resolveWebGl2ObserverTwinAllowed,
} from './kernel-device-backend';

type KernelBackendKind =
  | OwnedKernelRenderHost['kernel']['backendKind']
  | NonNullable<CreateKernelRendererOptions['kernel']>['backendKind'];

const GPU_TEX_COPY_SRC = 0x01;
const GPU_TEX_COPY_DST = 0x02;
const GPU_TEX_RENDER_ATTACHMENT = 0x10;
export interface KernelFramePassTimingSample {
  readonly labelId: number;
  readonly passKind: 'raster' | 'compute';
  readonly executionIndex: number;
  readonly beginningTick: bigint;
  readonly endTick: bigint;
  readonly durationNanoseconds: number;
  readonly equalTicks: boolean;
  readonly invertedTicks: boolean;
}

export interface KernelFrameTimingData {
  readonly timestampPeriodNanoseconds: number;
  readonly passCapacity: number;
  readonly droppedPassCount: number;
  readonly passes: readonly KernelFramePassTimingSample[];
}

/** The device facts a renderer reports, whichever side owns the device. */
export type KernelDeviceCaps = Pick<
  RhiCaps,
  'backendKind' | 'compute' | 'storageBuffer' | 'timestampQuery' | 'timestampPeriodNanoseconds'
> & {
  readonly rayQuery?: RhiCaps['rayQuery'] | undefined;
  readonly rgba16floatRenderable?: boolean | undefined;
  readonly rg11b10ufloatRenderable?: boolean | undefined;
  readonly textureCompressionBc?: boolean | undefined;
  readonly textureCompressionAstc?: boolean | undefined;
  readonly textureCompressionEtc2?: boolean | undefined;
  readonly samplerAliasing?: boolean | undefined;
  /** The device's limits by WebGPU name, when its owner reports them. */
  readonly limits?: Readonly<Record<string, number>> | undefined;
};

export interface KernelFrameTimingHandle {
  readonly resolve: () => Promise<
    Result<KernelFrameTimingData, { readonly message: string; readonly code?: string }>
  >;
  readonly release: () => void;
}

interface TimingPoolLimits {
  readonly maxPassesPerFrame: number;
  readonly maxFramesInFlight: number;
  readonly retentionFrames: number;
}

export function normalizeTimingPoolLimits(
  opts: RendererOptions['gpuPassTiming'],
): Result<TimingPoolLimits, GpuPassTimingError> | undefined {
  if (opts === undefined) return undefined;
  const limits: TimingPoolLimits = {
    maxPassesPerFrame: opts.maxPassesPerFrame ?? 256,
    maxFramesInFlight: opts.maxFramesInFlight ?? 8,
    retentionFrames: opts.retentionFrames ?? 8,
  };
  for (const [field, max] of [
    ['maxPassesPerFrame', 2048],
    ['maxFramesInFlight', 8],
    ['retentionFrames', 8],
  ] as const) {
    const value = limits[field];
    if (!Number.isInteger(value) || value < 1 || value > max) {
      return err({
        code: 'invalid-timing-options',
        expected: `${field} is an integer in [1, ${max}]`,
        hint: `set ${field} to an integer in [1, ${max}]`,
        detail: { field, value, min: 1, max },
      });
    }
  }
  return ok(limits);
}

export interface CreateKernelRendererOptions {
  /** Optional bounded GPU pass timing configuration (`timestamp-query`). */
  readonly gpuPassTiming?: RendererOptions['gpuPassTiming'];
  /** Optional pre-created RenderKernel execution target (e.g. `NativeRenderKernel`). */
  readonly kernel?: Parameters<typeof createKernelRenderHost>[0] | undefined;
  /** Optional explicit headless override for pre-created kernels (defaults to `canvas == null`). */
  readonly headless?: boolean | undefined;
  /** Backend preference (`'auto'` default: WebGPU with WebGL2 WASM fallback). */
  readonly renderBackend?: RendererOptions['renderBackend'];
  /**
   * Fixture seam for deterministic failure tests on the device the kernel owns.
   * `beforeSubmit` runs before each frame's commands are submitted; a returned fault rejects
   * that frame and nothing is submitted. `deviceLost` is asked once per device and its
   * promise is treated as that device's loss, beside the real one. Production code omits it.
   */
  readonly deviceFaults?:
    | {
        beforeSubmit?(): { readonly code?: string; readonly hint?: string } | undefined;
        deviceLost?(): Promise<{ readonly reason: string; readonly message: string }>;
      }
    | undefined;
  /**
   * Observes a kernel-owned WebGPU device: `deviceCreated` runs before the kernel creates any
   * resource on it, `frameSubmitted` after each frame's commands. RHI Debug attaches here.
   */
  readonly gpuDeviceObserver?:
    | {
        deviceCreated(device: GPUDevice): void | Promise<void>;
        frameSubmitted?(): void;
        deviceRetired?(reason: string): void;
        readonly journalBudgetBytes?: number | undefined;
        journalCreated?(
          read: () =>
            | { readonly ok: true; readonly bytes: Uint8Array }
            | { readonly ok: false; readonly reason: string },
        ): void;
      }
    | undefined;
  /**
   * Keeps a journal of the kernel's calls within this many bytes, so a frame can be captured
   * where no WebGPU device can be recorded: `captureKernelJournal` returns it and RHI Debug
   * re-executes it on a WebGPU kernel elsewhere. Past the budget the journal is dropped.
   */
  readonly kernelJournalBudgetBytes?: number | undefined;
  readonly androidBackendPolicy?: RendererOptions['androidBackendPolicy'];
  /** Optional pre-existing `AssetRegistry` (creates one with selected/default decoders when omitted). */
  readonly assets?: AssetRegistry | undefined;
  /** Explicit asset decoder subset used when `assets` is omitted (avoids importing full defaults). */
  readonly assetDecoderContributions?: readonly AssetDecoderContributionRef[] | undefined;
  /**
   * `'explicit'` (default when `assetDecoderContributions` is supplied directly): install only
   * `assetDecoderContributions`. `'extend'`: prepend `defaultAssetDecoderContributions` before
   * `assetDecoderContributions`.
   */
  readonly assetDecoderMode?: 'extend' | 'explicit' | undefined;
  readonly width?: number | undefined;
  readonly height?: number | undefined;
  readonly alpha?: boolean | undefined;
  readonly surfaceAlphaMode?: RendererOptions['surfaceAlphaMode'];
  readonly outputColorSpace?: OutputColorSpace | undefined;
  readonly shadowMapSize?: number | undefined;
  /** Static shadow depth ceiling in bytes (non-negative safe integer; default 64 MiB). */
  readonly staticShadowBudgetBytes?: number | undefined;
  readonly outputFormat?: GPUTextureFormat | undefined;
  readonly autoSyncAssets?: boolean | undefined;
  readonly autoSyncEcsFeatures?: boolean | undefined;
  /** Unified Global Illumination configuration (`StandardProfile.gi`). */
  readonly gi?: StandardGiProfile | undefined;
  /** Optional declarative DynamicGi HWRT auto-wire configuration. */
  readonly dynamicGi?: KernelRenderHostOptions['dynamicGi'];
  /** The water the host renders: `kernelWater` of `@forgeax/engine/water/render`. */
  readonly water?: KernelRenderHostOptions['water'];
  /** Optional Specular AA WGSL override forwarded to `KernelRenderHost`. */
  readonly specularAaWgsl?: string | undefined;
  /** Optional environment multi-scattering WGSL override forwarded to `KernelRenderHost`. */
  readonly environmentMultiScatteringWgsl?: string | undefined;
  /** Optional forward position-only depth prepass toggle forwarded to `KernelRenderHost`. */
  readonly forwardPositionOnlyDepth?: boolean | undefined;
  /** Optional pure-ESM Cordis render plugins installed onto the Thin RenderGraph Slot Host. */
  readonly renderPlugins?: KernelRenderHostOptions['renderPlugins'];
  /** Optional target capability set used when selecting `renderPlugins`. */
  readonly targetCapabilities?: KernelRenderHostOptions['targetCapabilities'];
}

export type KernelBackendQualityLoss = 'compute' | 'storage-buffer' | 'rgba16float-renderable';

/** Backend selection and fallback evidence derived from the created kernel host. */
export interface KernelBackendSelectionReport {
  readonly requested: KernelRequestedBackend;
  readonly attempted: readonly KernelDeviceBackend[];
  readonly selected: 'webgpu' | 'wgpu-webgl2' | 'native-kernel';
  readonly reason: string;
  readonly fallbackReason?: string | undefined;
  readonly qualityLoss?: readonly KernelBackendQualityLoss[] | undefined;
}

export interface KernelRuntimeRenderer {
  readonly host: KernelRenderHost;
  readonly assets: AssetRegistry;
  readonly backendKind: RendererBackendKind | 'native-kernel';
  /** The executor that replays this renderer's physical command stream, as its kernel reports it. */
  readonly kernelBackendKind: KernelBackendKind;
  /** Backend selection, retry attempts, and fallback evidence for the actually created host. */
  readonly backendSelection?: KernelBackendSelectionReport | undefined;
  /** What a kernel that owns its device reports about it; absent for an explicit kernel. */
  readonly kernelDeviceCaps?: KernelDeviceCaps | undefined;
  /** True when the selected WebGPU adapter is a CPU software/fallback adapter (e.g. SwiftShader/llvmpipe). */
  readonly isSoftwareAdapter?: boolean | undefined;
  /** Adapter identity reported by the selected WebGPU adapter, when available. */
  readonly adapterInfo?: KernelAdapterInfo | undefined;
  readonly outputFormat: GPUTextureFormat;
  readonly surfaceProfile?: 'dual-view' | 'raw-only' | undefined;
  readonly outputColorSpaceReport?: OutputColorSpaceReport | undefined;
  readonly setOutputColorSpace?:
    | ((colorSpace: OutputColorSpace) => Result<OutputColorSpaceReport, RhiError>)
    | undefined;
  readonly headless: boolean;
  readonly width: number;
  readonly height: number;
  resize(width: number, height: number): void;
  render(
    world: World,
    options?: Partial<KernelRenderWorldOptions>,
  ): ReturnType<KernelRenderHost['renderWorld']>;
  readback(
    world: World,
    options?: Partial<KernelRenderWorldOptions>,
  ): ReturnType<KernelRenderHost['readbackTicket']>;
  /** The kernel's call journal up to the last submitted frame; see `kernelJournalBudgetBytes`. */
  readonly captureKernelJournal?:
    | (() =>
        | { readonly ok: true; readonly bytes: Uint8Array }
        | { readonly ok: false; readonly reason: string }
        | undefined)
    | undefined;
  /** Consumes the hardware GPU pass timing handle captured during the most recent submit. */
  readonly consumeLastFrameTimingHandle?: (() => KernelFrameTimingHandle | undefined) | undefined;
  /** Resolves when all GPU commands submitted so far on this renderer's queue complete. */
  readonly onSubmittedWorkDone?: (() => Promise<void>) | undefined;
  /** Resolves if the underlying GPU device is lost. */
  readonly deviceLost?: Promise<unknown> | undefined;
  /** Subscribes to asynchronous GPU uncaptured errors translated to `RhiError`. */
  readonly onDeviceError?: ((listener: (error: RhiError) => void) => () => void) | undefined;
  /** The native WebGPU `GPUDevice` owned by the kernel when running on WebGPU. */
  readonly ownedGpuDevice?: GPUDevice | undefined;
  /** Returns the active presentation `GPUTexture` for host/canvas WebGPU targets. */
  readonly getPresentationTexture?: (() => GPUTexture | null | undefined) | undefined;
  dispose(): void;
}

function resolveCanvasDimensions(
  canvas: RhiCanvasTarget | null | undefined,
  optWidth: number | undefined,
  optHeight: number | undefined,
): { readonly width: number; readonly height: number } {
  const c = canvas as { readonly width?: number; readonly height?: number } | null | undefined;
  const w = Math.max(1, (optWidth ?? c?.width ?? 640) | 0);
  const h = Math.max(1, (optHeight ?? c?.height ?? 360) | 0);
  return { width: w, height: h };
}

function makeOutputColorSpaceFallback(
  observed: OutputColorSpaceFallbackObservation,
  reported?: string,
): OutputColorSpaceReport {
  return {
    status: 'fallback',
    requested: 'display-p3',
    effective: 'srgb',
    fallback: {
      code: 'canvas-color-space-unsupported',
      expected:
        "a canvas context whose getConfiguration().colorSpace is 'display-p3' after configure",
      hint:
        observed === 'configure-rejected'
          ? 'the backend rejected colorSpace display-p3; output stays sRGB-encoded and sRGB-presented'
          : 'this backend or host cannot present Display P3; output stays sRGB-encoded and sRGB-presented',
      detail: {
        requested: 'display-p3',
        observed,
        ...(reported === undefined ? {} : { reported }),
      },
    },
  };
}

function observeDisplayP3SurfaceConfig(
  configuration: { readonly colorSpace?: string | undefined } | undefined,
): OutputColorSpaceReport {
  if (configuration === undefined) return makeOutputColorSpaceFallback('configuration-absent');
  if (!('colorSpace' in configuration) || configuration.colorSpace === undefined) {
    return makeOutputColorSpaceFallback('color-space-absent');
  }
  if (configuration.colorSpace !== 'display-p3') {
    return makeOutputColorSpaceFallback('color-space-mismatch', String(configuration.colorSpace));
  }
  return appliedOutputColorSpace('display-p3');
}

function resolveSurfaceViewFormats(format: GPUTextureFormat, isWebGl2: boolean): TextureFormat[] {
  if (isWebGl2) return [];
  if (format === 'bgra8unorm') return ['bgra8unorm-srgb'];
  if (format === 'rgba8unorm') return ['rgba8unorm-srgb'];
  return [];
}

function wrapKernelRuntimeRenderer(params: {
  readonly host: KernelRenderHost;
  readonly assets: AssetRegistry;
  readonly backendKind: KernelRuntimeRenderer['backendKind'];
  readonly kernelBackendKind: KernelBackendKind;
  readonly backendSelection?: KernelBackendSelectionReport | undefined;
  readonly kernelDeviceCaps?: KernelDeviceCaps | undefined;
  readonly isSoftwareAdapter?: boolean | undefined;
  readonly adapterInfo?: KernelAdapterInfo | undefined;
  readonly outputFormat: GPUTextureFormat;
  readonly surfaceProfile?: 'dual-view' | 'raw-only' | undefined;
  readonly outputColorSpaceReport?: OutputColorSpaceReport | undefined;
  readonly reconfigureColorSpace?:
    | ((requested: OutputColorSpace) => Result<OutputColorSpaceReport, RhiError>)
    | undefined;
  readonly headless: boolean;
  readonly initialWidth: number;
  readonly initialHeight: number;
  readonly consumeLastFrameTimingHandle?: (() => KernelFrameTimingHandle | undefined) | undefined;
  readonly captureKernelJournal?: KernelRuntimeRenderer['captureKernelJournal'];
  readonly onSubmittedWorkDone?: (() => Promise<void>) | undefined;
  readonly deviceLost?: Promise<unknown> | undefined;
  readonly onDeviceError?: ((listener: (error: RhiError) => void) => () => void) | undefined;
  readonly ownedGpuDevice?: GPUDevice | undefined;
  readonly getPresentationTexture?: (() => GPUTexture | null | undefined) | undefined;
  readonly onDispose: () => void;
}): KernelRuntimeRenderer {
  let width = params.initialWidth;
  let height = params.initialHeight;
  let nextReadbackTicket = 90_000;
  let disposed = false;
  let outputColorSpaceReport: OutputColorSpaceReport =
    params.outputColorSpaceReport ?? appliedOutputColorSpace('srgb');

  return {
    host: params.host,
    assets: params.assets,
    backendKind: params.backendKind,
    kernelBackendKind: params.kernelBackendKind,
    ...(params.backendSelection === undefined ? {} : { backendSelection: params.backendSelection }),
    ...(params.kernelDeviceCaps === undefined ? {} : { kernelDeviceCaps: params.kernelDeviceCaps }),
    ...(params.isSoftwareAdapter === true ? { isSoftwareAdapter: true } : {}),
    ...(params.adapterInfo === undefined ? {} : { adapterInfo: params.adapterInfo }),
    outputFormat: params.outputFormat,
    surfaceProfile: params.surfaceProfile,
    get outputColorSpaceReport() {
      return outputColorSpaceReport;
    },
    setOutputColorSpace(requested: OutputColorSpace): Result<OutputColorSpaceReport, RhiError> {
      if (params.reconfigureColorSpace === undefined) {
        outputColorSpaceReport =
          requested === 'display-p3'
            ? makeOutputColorSpaceFallback('configuration-absent')
            : appliedOutputColorSpace('srgb');
        return ok(outputColorSpaceReport);
      }
      const next = params.reconfigureColorSpace(requested);
      if (!next.ok) return next;
      outputColorSpaceReport = next.value;
      return ok(outputColorSpaceReport);
    },
    headless: params.headless,
    get width() {
      return width;
    },
    get height() {
      return height;
    },
    resize(w, h) {
      width = Math.max(1, w | 0);
      height = Math.max(1, h | 0);
    },
    render(world, options) {
      return params.host.renderWorld(world, {
        width: options?.width ?? width,
        height: options?.height ?? height,
        ...options,
      });
    },
    async readback(world, options) {
      const ticketId = options?.readbackTicketId ?? ++nextReadbackTicket;
      const submitRes = params.host.renderWorld(world, {
        width: options?.width ?? width,
        height: options?.height ?? height,
        ...options,
        readbackTicketId: ticketId,
      });
      if (!submitRes.ok) return err(submitRes.error);
      return params.host.readbackTicket(ticketId);
    },
    ...(params.consumeLastFrameTimingHandle === undefined
      ? {}
      : { consumeLastFrameTimingHandle: params.consumeLastFrameTimingHandle }),
    ...(params.captureKernelJournal === undefined
      ? {}
      : { captureKernelJournal: params.captureKernelJournal }),
    ...(params.onSubmittedWorkDone === undefined
      ? {}
      : { onSubmittedWorkDone: params.onSubmittedWorkDone }),
    ...(params.deviceLost === undefined ? {} : { deviceLost: params.deviceLost }),
    ...(params.onDeviceError === undefined ? {} : { onDeviceError: params.onDeviceError }),
    ...(params.ownedGpuDevice === undefined ? {} : { ownedGpuDevice: params.ownedGpuDevice }),
    ...(params.getPresentationTexture === undefined
      ? {}
      : { getPresentationTexture: params.getPresentationTexture }),
    dispose() {
      if (disposed) return;
      disposed = true;
      params.onDispose();
    },
  };
}

function createExplicitKernelRenderer(
  canvas: RhiCanvasTarget | null | undefined,
  assets: AssetRegistry,
  dims: { readonly width: number; readonly height: number },
  options: CreateKernelRendererOptions & {
    readonly kernel: NonNullable<CreateKernelRendererOptions['kernel']>;
  },
): Result<KernelRuntimeRenderer, EngineEnvironmentError> {
  const format: GPUTextureFormat = options.outputFormat ?? 'rgba8unorm';
  const headless = options.headless ?? (canvas === null || canvas === undefined);
  const hostRes = createKernelRenderHost(options.kernel, {
    headless,
    outputFormat: format,
    shadowMapSize: options.shadowMapSize,
    staticShadowBudgetBytes: options.staticShadowBudgetBytes,
    autoSyncAssets: options.autoSyncAssets,
    autoSyncEcsFeatures: options.autoSyncEcsFeatures,
    ...(options.gi === undefined ? {} : { gi: options.gi }),
    ...(options.dynamicGi === undefined ? {} : { dynamicGi: options.dynamicGi }),
    ...(options.water === undefined ? {} : { water: options.water }),
    ...(options.specularAaWgsl === undefined ? {} : { specularAaWgsl: options.specularAaWgsl }),
    ...(options.environmentMultiScatteringWgsl === undefined
      ? {}
      : { environmentMultiScatteringWgsl: options.environmentMultiScatteringWgsl }),
    ...(options.forwardPositionOnlyDepth === undefined
      ? {}
      : { forwardPositionOnlyDepth: options.forwardPositionOnlyDepth }),
    ...(options.renderPlugins === undefined ? {} : { renderPlugins: options.renderPlugins }),
    ...(options.targetCapabilities === undefined
      ? {}
      : { targetCapabilities: options.targetCapabilities }),
  } as KernelRenderHostOptions);
  if (!hostRes.ok) {
    return err(new EngineEnvironmentError(hostRes.error.message));
  }
  return ok(
    wrapKernelRuntimeRenderer({
      host: hostRes.value,
      assets,
      backendKind: 'native-kernel',
      kernelBackendKind: options.kernel.backendKind,
      backendSelection: {
        requested: options.renderBackend ?? 'auto',
        attempted: [],
        selected: 'native-kernel',
        reason: 'explicit-kernel',
      },
      outputFormat: format,
      headless,
      initialWidth: dims.width,
      initialHeight: dims.height,
      onDispose: () => hostRes.value.dispose(),
    }),
  );
}

function isBrowserCanvas(canvas: unknown): canvas is HTMLCanvasElement | OffscreenCanvas {
  return (
    (typeof HTMLCanvasElement !== 'undefined' && canvas instanceof HTMLCanvasElement) ||
    (typeof OffscreenCanvas !== 'undefined' && canvas instanceof OffscreenCanvas)
  );
}

/** A host target's WebGPU context, configured on the kernel's device. */
interface HostTargetBinding {
  readonly hostSurface: (device: GPUDevice) => () => GPUTexture;
  profile?: 'dual-view' | 'raw-only';
  /** Set once the target is configured: reconfigures it in a colour space. */
  configure:
    | ((colorSpace: OutputColorSpace) => GPUCanvasConfiguration | null | undefined)
    | undefined;
  /** Set once the target is configured: yields its current presentation texture. */
  currentTexture: (() => GPUTexture | null | undefined) | undefined;
}

function bindHostTarget(
  hostTarget: RhiCanvasTarget,
  outputFormat: GPUTextureFormat | undefined,
  alphaMode: 'opaque' | 'premultiplied',
): HostTargetBinding {
  const binding: HostTargetBinding = {
    configure: undefined,
    currentTexture: undefined,
    hostSurface: (device) => {
      const context = (
        hostTarget as unknown as { getContext(kind: 'webgpu'): GPUCanvasContext | null }
      ).getContext('webgpu');
      if (context === null || typeof context.configure !== 'function') {
        throw new Error('kernel-wgpu-unsupported-canvas: the target has no WebGPU context');
      }
      const format =
        outputFormat ??
        (
          globalThis as {
            navigator?: { gpu?: { getPreferredCanvasFormat?: () => GPUTextureFormat } };
          }
        ).navigator?.gpu?.getPreferredCanvasFormat?.() ??
        'bgra8unorm';
      const base: GPUCanvasConfiguration = {
        device,
        format,
        alphaMode,
        usage: GPU_TEX_RENDER_ATTACHMENT | GPU_TEX_COPY_SRC | GPU_TEX_COPY_DST,
        viewFormats: resolveSurfaceViewFormats(format, false) as GPUTextureFormat[],
      };
      context.configure(base);
      binding.profile = base.viewFormats?.length ? 'dual-view' : 'raw-only';
      binding.configure = (colorSpace) => {
        context.configure(colorSpace === 'display-p3' ? { ...base, colorSpace } : base);
        return (
          context as { getConfiguration?: () => GPUCanvasConfiguration | null }
        ).getConfiguration?.();
      };
      const getCurrent = () => context.getCurrentTexture();
      binding.currentTexture = getCurrent;
      return getCurrent;
    },
  };
  return binding;
}

type OwnedKernelHost =
  Awaited<ReturnType<typeof createKernelRenderHostForCanvas>> extends Result<infer Owned, unknown>
    ? Owned
    : never;

function kernelDeviceCapsOf(
  backend: 'webgpu' | 'webgl2',
  owned: OwnedKernelHost,
): KernelDeviceCaps {
  const period = owned.timestampPeriodNanoseconds;
  return {
    backendKind: backend === 'webgpu' ? 'webgpu' : 'wgpu-webgl2',
    compute: backend === 'webgpu',
    storageBuffer: backend === 'webgpu',
    timestampQuery: period !== undefined,
    timestampPeriodNanoseconds: period ?? null,
    // WebGPU makes rgba16float renderable and lets bindings share a sampler; the WebGL2
    // device makes neither promise.
    ...(backend === 'webgpu' ? { rgba16floatRenderable: true, samplerAliasing: true } : {}),
    rg11b10ufloatRenderable: owned.kernel.supportsRg11b10ufloatRenderable(),
    textureCompressionBc: owned.kernel.textureCompressionBc === true,
    textureCompressionAstc: owned.kernel.textureCompressionAstc === true,
    textureCompressionEtc2: owned.kernel.textureCompressionEtc2 === true,
    ...(owned.deviceLimits === undefined ? {} : { limits: owned.deviceLimits }),
  };
}

/** A host target is configured here, not by the kernel. */
function negotiateHostTargetColorSpace(
  configure: NonNullable<HostTargetBinding['configure']>,
  requested: OutputColorSpace,
): OutputColorSpaceReport {
  if (requested !== 'display-p3') {
    configure('srgb');
    return appliedOutputColorSpace('srgb');
  }
  let report: OutputColorSpaceReport;
  try {
    report = observeDisplayP3SurfaceConfig(configure('display-p3') ?? undefined);
  } catch {
    report = makeOutputColorSpaceFallback('configure-rejected');
  }
  if (report.effective !== 'display-p3') configure('srgb');
  return report;
}

/** The canvas is the authority for what it presents; the kernel only requests the change. */
function negotiateSurfaceColorSpace(
  owned: OwnedKernelHost,
  backend: 'webgpu' | 'webgl2',
  surface: HTMLCanvasElement | OffscreenCanvas | null,
  requested: OutputColorSpace,
): OutputColorSpaceReport {
  const applied = owned.setSurfaceColorSpace?.(requested);
  if (requested !== 'display-p3') return appliedOutputColorSpace('srgb');
  if (applied === undefined || !applied.ok || !applied.value) {
    return makeOutputColorSpaceFallback('configure-rejected');
  }
  const context = backend === 'webgpu' ? (surface?.getContext('webgpu') ?? null) : null;
  return observeDisplayP3SurfaceConfig(
    (
      context as { getConfiguration?: () => { colorSpace?: string } | null } | null
    )?.getConfiguration?.() ?? undefined,
  );
}

type OwnedKernelHostOptions = Parameters<typeof createKernelRenderHostForCanvas>[1];

function ownedKernelHostOptions(
  options: CreateKernelRendererOptions,
  device: {
    readonly wgpuWasmModule: unknown;
    readonly backend: 'webgpu' | 'webgl2';
    readonly alphaMode: 'opaque' | 'premultiplied';
    readonly hostSurface: HostTargetBinding['hostSurface'] | undefined;
    /** On WebGL2 an observer makes the kernel run a WebGPU twin; not where none may run. */
    readonly twinAllowed: boolean;
  },
): OwnedKernelHostOptions {
  const { hostSurface, backend } = device;
  return {
    wgpuWasmModule: device.wgpuWasmModule as OwnedKernelHostOptions['wgpuWasmModule'],
    backend,
    // Premultiplied unless the caller asked for opaque.
    surfaceAlphaMode: device.alphaMode,
    ...(hostSurface === undefined || backend !== 'webgpu' ? {} : { hostSurface }),
    ...(options.gpuDeviceObserver === undefined
      ? {}
      : { gpuDeviceObserver: options.gpuDeviceObserver }),
    ...(options.deviceFaults?.beforeSubmit === undefined
      ? {}
      : { submitFault: options.deviceFaults.beforeSubmit }),
    captureTwin: device.twinAllowed,
    ...(options.outputFormat === undefined ? {} : { outputFormat: options.outputFormat }),
    ...(options.kernelJournalBudgetBytes === undefined
      ? {}
      : { journalBudgetBytes: options.kernelJournalBudgetBytes }),
    shadowMapSize: options.shadowMapSize,
    staticShadowBudgetBytes: options.staticShadowBudgetBytes,
    autoSyncAssets: options.autoSyncAssets,
    autoSyncEcsFeatures: options.autoSyncEcsFeatures,
    ...(options.gi === undefined ? {} : { gi: options.gi }),
    ...(options.dynamicGi === undefined ? {} : { dynamicGi: options.dynamicGi }),
    ...(options.water === undefined ? {} : { water: options.water }),
    ...(options.specularAaWgsl === undefined ? {} : { specularAaWgsl: options.specularAaWgsl }),
    ...(options.environmentMultiScatteringWgsl === undefined
      ? {}
      : { environmentMultiScatteringWgsl: options.environmentMultiScatteringWgsl }),
    ...(options.forwardPositionOnlyDepth === undefined
      ? {}
      : { forwardPositionOnlyDepth: options.forwardPositionOnlyDepth }),
    ...(options.renderPlugins === undefined ? {} : { renderPlugins: options.renderPlugins }),
    ...(options.targetCapabilities === undefined
      ? {}
      : { targetCapabilities: options.targetCapabilities }),
  } as OwnedKernelHostOptions;
}

function enableKernelPassTiming(
  options: CreateKernelRendererOptions,
  owned: OwnedKernelHost,
): boolean {
  const limits = normalizeTimingPoolLimits(options.gpuPassTiming);
  return (
    limits?.ok === true &&
    owned.enablePassTiming?.(limits.value.maxPassesPerFrame, limits.value.maxFramesInFlight) ===
      true
  );
}

function deriveBackendQualityLoss(
  caps: KernelDeviceCaps,
): readonly KernelBackendQualityLoss[] | undefined {
  const loss: KernelBackendQualityLoss[] = [];
  if (!caps.compute) loss.push('compute');
  if (!caps.storageBuffer) loss.push('storage-buffer');
  if (caps.rgba16floatRenderable !== true) loss.push('rgba16float-renderable');
  return loss.length === 0 ? undefined : loss;
}

function buildKernelBackendSelectionReport(
  decision: Awaited<ReturnType<typeof resolveKernelDeviceBackend>>,
  attempted: readonly KernelDeviceBackend[],
  selectedBackend: 'webgpu' | 'wgpu-webgl2',
  webgpuFailureReason: string | undefined,
  qualityLoss: ReturnType<typeof deriveBackendQualityLoss>,
): KernelBackendSelectionReport {
  const fallbackReason =
    webgpuFailureReason ??
    (decision.requested === 'auto' && selectedBackend === 'wgpu-webgl2'
      ? decision.reason
      : undefined);
  return {
    requested: decision.requested,
    attempted,
    selected: selectedBackend,
    reason: webgpuFailureReason === undefined ? decision.reason : 'auto-webgpu-retry-webgl2',
    ...(fallbackReason === undefined ? {} : { fallbackReason }),
    ...(qualityLoss === undefined ? {} : { qualityLoss }),
  };
}

function resolveCanvasAdapterRuntimeInfo(
  backend: KernelDeviceBackend,
  decision: KernelBackendDecision,
  capturedOwnedGpuDevice: GPUDevice | undefined,
): {
  readonly isSoftwareAdapter?: true;
  readonly adapterInfo?: KernelAdapterInfo;
} {
  const adapterInfo =
    backend === 'webgpu'
      ? (decision.adapterInfo ?? readWebGpuAdapterInfo(capturedOwnedGpuDevice))
      : undefined;
  const isSoftwareAdapter =
    decision.isSoftwareAdapter === true || isSoftwareAdapterInfo(adapterInfo);
  return {
    ...(isSoftwareAdapter ? { isSoftwareAdapter: true as const } : {}),
    ...(adapterInfo === undefined ? {} : { adapterInfo }),
  };
}

function kernelModuleUnavailableError(label: string, reason: string): EngineEnvironmentError {
  return new EngineEnvironmentError(`the render-wasm ${label} module is unavailable: ${reason}`);
}

function resolveKernelSurfaceProfile(
  backend: KernelDeviceBackend,
  surface: RhiCanvasTarget | null,
  hostBindingProfile: 'dual-view' | 'raw-only' | undefined,
): 'dual-view' | 'raw-only' | undefined {
  if (hostBindingProfile !== undefined) return hostBindingProfile;
  if (backend === 'webgl2') return 'raw-only';
  const context = surface?.getContext('webgpu') as GPUCanvasContext | null | undefined;
  const configured = context?.getConfiguration?.();
  if (!configured) return undefined;
  return configured.viewFormats?.some((format) => format.endsWith('-srgb'))
    ? 'dual-view'
    : 'raw-only';
}

function ownedKernelRuntimeExtras(
  backend: KernelDeviceBackend,
  owned: OwnedKernelRenderHost,
  timingEnabled: boolean,
  capturedOwnedGpuDevice: GPUDevice | undefined,
  surface: RhiCanvasTarget | null,
  hostCurrentTexture: (() => GPUTexture | null | undefined) | undefined,
) {
  return {
    ...(timingEnabled ? { consumeLastFrameTimingHandle: () => owned.takeFrameTiming?.() } : {}),
    ...(owned.captureKernelJournal === undefined
      ? {}
      : { captureKernelJournal: owned.captureKernelJournal }),
    ...(backend === 'webgpu' && capturedOwnedGpuDevice !== undefined
      ? { ownedGpuDevice: capturedOwnedGpuDevice }
      : {}),
    ...(backend === 'webgpu'
      ? {
          getPresentationTexture: () =>
            hostCurrentTexture?.() ??
            (surface?.getContext('webgpu') as GPUCanvasContext | null)?.getCurrentTexture() ??
            undefined,
        }
      : {}),
  };
}

async function retryCanvasKernelOnWebGl2(
  createOwned: (
    targetBackend: KernelDeviceBackend,
    allowTwin: boolean,
    wgpuWasmModule: unknown,
  ) => ReturnType<typeof createKernelRenderHostForCanvas>,
  resolveTwinAllowed: (
    targetBackend: KernelDeviceBackend,
    webgpuAttemptFailed: boolean,
  ) => Promise<boolean>,
): Promise<
  Result<
    { readonly owned: Awaited<ReturnType<typeof createKernelRenderHostForCanvas>> },
    EngineEnvironmentError
  >
> {
  const fallbackModule = await loadKernelWasmModule('webgl2');
  if (!fallbackModule.ok) {
    return err(kernelModuleUnavailableError('webgl2 fallback', fallbackModule.reason));
  }
  const retryTwinAllowed = await resolveTwinAllowed('webgl2', true);
  return ok({ owned: await createOwned('webgl2', retryTwinAllowed, fallbackModule.module) });
}

/**
 * Assembles a renderer whose in-WASM kernel creates the device for `canvas` and presents to it.
 * WebGPU is probed before it is chosen, because a canvas that has produced a WebGPU context
 * cannot fall back to WebGL2 afterwards.
 */
async function createCanvasKernelRenderer(
  canvas: RhiCanvasTarget | null | undefined,
  assets: AssetRegistry,
  dims: { readonly width: number; readonly height: number },
  options: CreateKernelRendererOptions,
): Promise<Result<KernelRuntimeRenderer, EngineEnvironmentError>> {
  const { surface, hostTarget } = kernelPresentationTargets(canvas);
  const alphaMode =
    options.surfaceAlphaMode ?? (options.alpha === false ? 'opaque' : 'premultiplied');
  const hostBinding =
    hostTarget === null ? undefined : bindHostTarget(hostTarget, options.outputFormat, alphaMode);
  const hostSurface = hostBinding?.hostSurface;
  const decision = await resolveKernelDeviceBackend(options);
  let backend: KernelDeviceBackend = decision.backend;
  const loadedKernelModule = await loadKernelWasmModule(backend);
  if (!loadedKernelModule.ok) {
    return err(kernelModuleUnavailableError('kernel', loadedKernelModule.reason));
  }
  let capturedOwnedGpuDevice: GPUDevice | undefined;
  const createOwned = async (
    targetBackend: KernelDeviceBackend,
    allowTwin: boolean,
    wgpuWasmModule: unknown,
  ) => {
    capturedOwnedGpuDevice = undefined;
    const captureTwinModule =
      allowTwin && targetBackend === 'webgl2'
        ? await loadKernelWasmModule('webgpu').then((res) => (res.ok ? res.module : undefined))
        : undefined;
    const userObserver = options.gpuDeviceObserver;
    const effectiveOptions: CreateKernelRendererOptions =
      targetBackend === 'webgpu'
        ? {
            ...options,
            gpuDeviceObserver: {
              ...(userObserver === undefined ? {} : userObserver),
              async deviceCreated(device) {
                await userObserver?.deviceCreated(device);
                capturedOwnedGpuDevice = device;
              },
            },
          }
        : options;
    return createKernelRenderHostForCanvas(
      targetBackend === 'webgl2' && hostTarget !== null
        ? (hostTarget as unknown as Parameters<typeof createKernelRenderHostForCanvas>[0])
        : surface,
      {
        ...ownedKernelHostOptions(effectiveOptions, {
          wgpuWasmModule,
          backend: targetBackend,
          alphaMode,
          hostSurface,
          twinAllowed: allowTwin,
        }),
        ...(captureTwinModule === undefined
          ? {}
          : {
              captureTwinModule: captureTwinModule as Parameters<
                typeof createKernelRenderHostForCanvas
              >[1]['captureTwinModule'],
            }),
      },
    );
  };
  const attempted: KernelDeviceBackend[] = [backend];
  let webgpuFailureReason: string | undefined;
  const resolveTwinAllowed = async (
    targetBackend: KernelDeviceBackend,
    webgpuAttemptFailed: boolean,
  ): Promise<boolean> =>
    options.gpuDeviceObserver !== undefined &&
    (await resolveWebGl2ObserverTwinAllowed(decision, targetBackend, webgpuAttemptFailed));
  const initialTwinAllowed = await resolveTwinAllowed(backend, false);
  let ownedRes = await createOwned(backend, initialTwinAllowed, loadedKernelModule.module);
  if (
    !ownedRes.ok &&
    hostTarget === null &&
    mayRetryKernelOnWebGl2(decision.requested, backend, ownedRes.error.hint)
  ) {
    // Everything reported below describes the device the kernel ended up on.
    webgpuFailureReason = ownedRes.error.hint || ownedRes.error.message;
    backend = 'webgl2';
    attempted.push(backend);
    const retried = await retryCanvasKernelOnWebGl2(createOwned, resolveTwinAllowed);
    if (!retried.ok) return retried;
    ownedRes = retried.value.owned;
  }
  if (!ownedRes.ok) {
    return err(
      new EngineEnvironmentError(`kernel host creation failed: ${ownedRes.error.message}`),
    );
  }
  const owned = ownedRes.value;
  const timingEnabled = enableKernelPassTiming(options, owned);
  const kernelDeviceCaps = kernelDeviceCapsOf(backend, owned);
  const selectedBackend: 'webgpu' | 'wgpu-webgl2' = backend === 'webgpu' ? 'webgpu' : 'wgpu-webgl2';
  const qualityLoss = deriveBackendQualityLoss(kernelDeviceCaps);
  const backendSelection = buildKernelBackendSelectionReport(
    decision,
    attempted,
    selectedBackend,
    webgpuFailureReason,
    qualityLoss,
  );
  const negotiateColorSpace = (requested: OutputColorSpace): OutputColorSpaceReport =>
    hostBinding?.configure !== undefined
      ? negotiateHostTargetColorSpace(hostBinding.configure, requested)
      : negotiateSurfaceColorSpace(owned, backend, surface, requested);
  const outputColorSpaceReport = negotiateColorSpace(options.outputColorSpace ?? 'srgb');
  // Use the configured presentation views. Format support alone cannot tell
  // whether the owner actually requested an sRGB view of the raw surface.
  const surfaceProfile = () => resolveKernelSurfaceProfile(backend, surface, hostBinding?.profile);
  return ok(
    wrapKernelRuntimeRenderer({
      host: owned.host,
      assets,
      backendKind: selectedBackend,
      kernelBackendKind: owned.kernel.backendKind,
      backendSelection,
      kernelDeviceCaps,
      ...resolveCanvasAdapterRuntimeInfo(backend, decision, capturedOwnedGpuDevice),
      ...ownedKernelRuntimeExtras(
        backend,
        owned,
        timingEnabled,
        capturedOwnedGpuDevice,
        surface,
        hostBinding?.currentTexture,
      ),
      outputFormat: owned.surfaceFormat ?? options.outputFormat ?? 'rgba8unorm',
      headless: surface === null && hostTarget === null,
      initialWidth: dims.width,
      initialHeight: dims.height,
      ...ownedDeviceSignals(owned, options.deviceFaults?.deviceLost?.()),
      outputColorSpaceReport,
      surfaceProfile: surfaceProfile(),
      reconfigureColorSpace: (requested) => ok(negotiateColorSpace(requested)),
      onSubmittedWorkDone: () => owned.kernel.onSubmittedWorkDone(),
      onDispose: () => owned.dispose(),
    }),
  );
}

/**
 * A browser canvas is the kernel's surface. Any other canvas object is a host target: on
 * WebGPU the kernel draws into the texture its WebGPU context hands out, on the kernel's own
 * device; on WebGL2 the kernel binds the target's own WebGL2 context, as for a DOM canvas.
 */
function kernelPresentationTargets(canvas: RhiCanvasTarget | null | undefined): {
  surface: HTMLCanvasElement | OffscreenCanvas | null;
  hostTarget: RhiCanvasTarget | null;
} {
  if (canvas === null || canvas === undefined) return { surface: null, hostTarget: null };
  return isBrowserCanvas(canvas)
    ? { surface: canvas, hostTarget: null }
    : { surface: null, hostTarget: canvas };
}

/** The loss promise and error subscription of the kernel's device, with any injected loss. */
function ownedDeviceSignals(owned: OwnedKernelHost, injectedLoss: OwnedKernelHost['deviceLost']) {
  return {
    deviceLost:
      injectedLoss === undefined || owned.deviceLost === undefined
        ? (injectedLoss ?? owned.deviceLost)
        : Promise.race([owned.deviceLost, injectedLoss]),
    ...(owned.onDeviceError === undefined
      ? {}
      : {
          onDeviceError: (listener: (error: RhiError) => void) =>
            owned.onDeviceError?.((message) => listener(kernelDeviceError(message))) ?? (() => {}),
        }),
  };
}

/** A device error of a kernel that owns its device, as wgpu formats it, in the RHI error union. */
export function kernelDeviceError(message: string): RhiError {
  if (message.startsWith('OutOfMemory'))
    return new RhiError({
      code: 'oom',
      expected: 'sufficient GPU memory to satisfy the allocation',
      hint: `GPU out-of-memory: ${message}`,
    });
  if (message.startsWith('Internal'))
    return new RhiError({
      code: 'internal-error',
      expected: 'the GPU driver to execute valid work',
      hint: `GPU internal error: ${message}`,
    });
  return new RhiError({
    code: /shader|wgsl/i.test(message) ? 'shader-compile-failed' : 'queue-submit-failed',
    expected: 'every submitted frame to pass GPU validation',
    hint: `GPU validation error: ${message}`,
  });
}

/**
 * Assembles a unified RenderKernel-backed runtime renderer for ECS scenes, supporting
 * live browser/canvas presentation, headless Dawn/Node readback, and Native Metal/DX12/Vulkan.
 */
export async function createKernelRenderer(
  canvas: RhiCanvasTarget | null | undefined,
  options: CreateKernelRendererOptions = {},
): Promise<Result<KernelRuntimeRenderer, EngineEnvironmentError>> {
  const assets = options.assets ?? new AssetRegistry();
  if (options.assets === undefined) {
    if (options.assetDecoderContributions !== undefined) {
      installAssetDecoderContributions(assets, options.assetDecoderContributions);
    } else {
      const { installDefaultAssetDecoders } = await import('./asset-contributions');
      installDefaultAssetDecoders(assets);
    }
  }
  const dims = resolveCanvasDimensions(canvas, options.width, options.height);

  if (options.kernel !== undefined) {
    return createExplicitKernelRenderer(canvas, assets, dims, {
      ...options,
      kernel: options.kernel,
    });
  }

  return createCanvasKernelRenderer(canvas, assets, dims, options);
}
