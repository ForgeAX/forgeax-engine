// Main-thread App assembly is loaded after the browser selects its execution realm.
import { type AssetRegistry, createCatalogSource } from '@forgeax/engine-assets-runtime';
import type { AudioBackend } from '@forgeax/engine-audio';
import { createWorldContext, World, worldPlugin } from '@forgeax/engine-ecs';
import type { InputBackend } from '@forgeax/engine-input';
import type { Platform } from '@forgeax/engine-platform';
import { createBrowserPlatform } from '@forgeax/engine-platform/browser';
import type { Context, Fiber, Plugin } from '@forgeax/engine-plugin';
import type { Renderer } from '@forgeax/engine-render';
import type { DebugDrawSource } from '@forgeax/engine-render/debug-draw';
import type { RendererHostAssembly } from '@forgeax/engine-render/internal/host-contract';
import type { CaptureFrameOptions, RecorderAttachment } from '@forgeax/engine-rhi-debug';
import * as engineRuntimeModule from '@forgeax/engine-runtime';
import { createDevImportTransport, EngineEnvironmentError } from '@forgeax/engine-runtime';
import { err, ok, type Result } from '@forgeax/engine-types';
import {
  getAudioHostHooks,
  setPendingPhysicsStartupOptions,
} from '@forgeax/engine-types/internal/domain-hooks';
import {
  type BuildAppArgs,
  buildApp,
  createFrameInspectionRef,
  type FrameInspectionRef,
  makeLocalExecutionControl,
  type PluginProjectionBridge,
  startRemoteServer,
} from './app-assembly';
import { type AssetRuntimeAssembly, createAssetRuntimeAssembly } from './asset-runtime-catalog';
import type { BrowserExecutionContext } from './browser';
import {
  publishBrowserFrameCompleted,
  publishBrowserFrameSubmitted,
  resetBrowserFrameProgress,
} from './browser-frame-signal';
import { canvasAspectPlugin } from './canvas-policy';
import {
  observeCanvasDeviceLimit,
  refreshCanvasDeviceLimit,
  syncCanvasDrawingBuffer,
} from './canvas-sizing';
import { syncRendererStartupProfileForBackend } from './configuration-apply';
import type { ConfiguredAppOptions, EngineStartupPlan } from './configuration-core';
import { AppError, makeAppError } from './errors';
import {
  activateExecutionRoot,
  executionBootstrapHostPlugin,
  type PreparedExecutionBootstrap,
  prepareBootstrapEntry,
} from './execution';
import type { LocalExecutionControl } from './execution/control';
import { RENDER_HOST_FIELDS, rendererStartupFields } from './execution/protocol';
import { createAppHostAudio } from './host-audio';
import { coreEngineProfile, engineProfile } from './internal/engine-profile';
import { attachInputAuto, type InputAttachHandle } from './internal/input-attach';
import { createKernelDeviceRecorder } from './internal/kernel-device-recorder';
import { remoteServerPlugin } from './internal/remote-server-plugin';
import {
  createRhiCapture,
  type RhiCapture,
  subscribeRhiCaptureSubmitted,
} from './internal/rhi-capture';
import { constructKernelBrowserRendererHost } from './kernel-compat-browser-host';
import type { AppLevelService } from './levels/level-service';
import type { stageLocalAppLevels } from './levels/local-app-levels';
import type { RenderFeatureHost } from './renderer-plugin';
import type {
  App,
  AppHostAdapter,
  AppWater,
  BrowserRemoteBridgeAdapter,
  BundlerOptions,
  CanvasAppError,
  CreateAppOptions,
} from './types';

type RendererBootstrapDiagnostic = {
  readonly name: string;
  readonly startedAt: number;
  readonly previousElapsedMs: number;
  readonly detail?: Readonly<Record<string, unknown>>;
};

function markRendererBootstrapStage(
  name: string,
  detail?: Readonly<Record<string, unknown>>,
): void {
  const host = globalThis as {
    __forgeaxRendererBootstrap?: RendererBootstrapDiagnostic;
  };
  const previous = host.__forgeaxRendererBootstrap;
  const now = Date.now();
  host.__forgeaxRendererBootstrap = {
    name,
    startedAt: now,
    previousElapsedMs: previous === undefined ? 0 : now - previous.startedAt,
    ...(detail === undefined ? {} : { detail }),
  };
}

function rhiDebugHostPlugin(dispose: () => void): Plugin {
  return {
    name: 'rhi-debug-host',
    apply(ctx) {
      ctx.effect(() => dispose, 'rhi-debug/host');
    },
  };
}

/** Programmer configuration: reject before any realm creates an AssetRegistry or Renderer. */
async function browserRuntimePacks(options: ConfiguredAppOptions['runtimePacks']) {
  if (!options?.authored?.length || options.tasks !== undefined || typeof Worker !== 'function')
    return { options, dispose: () => {} };
  const { createBrowserTaskPool } = await import('./execution/browser-task-worker');
  const tasks = createBrowserTaskPool();
  return { options: { ...options, tasks }, dispose: () => tasks.dispose() };
}

function buildLocalBrowserProfile(input: {
  readonly canvas: HTMLCanvasElement;
  readonly opts: ConfiguredAppOptions | undefined;
  readonly bundler: AppHostAdapter | undefined;
  readonly preparedExecutionBootstrap: PreparedExecutionBootstrap | undefined;
  readonly rendering: Extract<
    Awaited<ReturnType<typeof constructBrowserRendering>>,
    { readonly ok: true }
  >['value'];
  readonly localLevels: ReturnType<typeof stageLocalAppLevels>;
  readonly levelServicePlugin: (service: AppLevelService) => Plugin;
  readonly optionalPlugins: ConfiguredAppOptions['optionalPlugins'];
  readonly inputBackend: ReturnType<typeof acquireAppInput>['backend'] | undefined;
  readonly inputHandle: ReturnType<typeof acquireAppInput>['handle'] | undefined;
  readonly runtimePacksOptions: ConfiguredAppOptions['runtimePacks'];
  readonly cleanupRhiDebugHost: () => void;
  readonly onDebugDrawReady: (value: DebugDrawSource) => void;
}): Plugin[] {
  const { opts, bundler, preparedExecutionBootstrap, rendering, optionalPlugins } = input;
  const pluginPrograms = preparedExecutionBootstrap?.pluginPrograms ?? opts?.pluginPrograms;
  const water = appWaterFor(opts, preparedExecutionBootstrap);
  const selectedProfile = preparedExecutionBootstrap?.profile ?? opts?.profile ?? 'full';
  const profileBase = {
    renderer: rendering.renderer,
    ...(water === undefined ? {} : { water }),
    assetAssembly: rendering.assetAssembly,
    pluginPrograms,
    runtimePacks: input.runtimePacksOptions,
    rendererDebugDrawHost: rendering.debugDrawHost,
    rendererFeatureHost: rendering.featureHost,
    assets: rendering.assets,
    input: input.inputBackend,
    inputDispose: input.inputHandle?.cleanup,
    pointerSurfaceSize: () => input.canvas,
    onDebugDrawReady: input.onDebugDrawReady,
    extensions: [
      input.levelServicePlugin(input.localLevels.owner.service),
      ...browserHostServicePlugins(opts, bundler, optionalPlugins, preparedExecutionBootstrap),
      rhiDebugHostPlugin(input.cleanupRhiDebugHost),
      ...browserUserPlugins(
        input.canvas,
        rendering.renderer,
        opts,
        preparedExecutionBootstrap,
        input.inputBackend,
      ),
      canvasDeviceLimitPlugin(input.canvas, rendering.renderer, opts?.canvasPixelRatio),
      canvasAspectPlugin(() => {
        syncCanvasDrawingBuffer(input.canvas, undefined, opts?.canvasPixelRatio);
        return input.canvas;
      }),
    ],
  };
  return selectedProfile === 'core'
    ? coreEngineProfile(profileBase)
    : engineProfile({
        ...profileBase,
        animationEnabled: optionalPlugins?.animation !== false,
        animation: opts?.animation,
        ...((preparedExecutionBootstrap?.animationPlugins ?? opts?.animationPlugins) === undefined
          ? {}
          : {
              animationPlugins:
                preparedExecutionBootstrap?.animationPlugins ?? opts?.animationPlugins,
            }),
      });
}

function attachBrowserRemoteBridgeIfConfigured(
  bundler: AppHostAdapter | undefined,
  app: App,
  pluginProjection: PluginProjectionBridge,
  rhiCapture: RhiCapture | undefined,
  opts: ConfiguredAppOptions | undefined,
  installAppPlugin: (plugin: Plugin) => Promise<Fiber>,
  onRelease: (release: () => void) => void,
): Promise<Fiber> | undefined {
  const browserBridge = bundler?.browserRemoteBridge;
  if (browserBridge === undefined) return undefined;
  return installAppPlugin(
    browserRemoteBridgePlugin(browserBridge, app, pluginProjection, rhiCapture, opts, onRelease),
  );
}

export async function createLocalBrowserApp(
  canvas: HTMLCanvasElement,
  opts: ConfiguredAppOptions | undefined,
  bundler: AppHostAdapter | undefined,
  selected?: { readonly bootstrapUrl: string; readonly context: BrowserExecutionContext },
): Promise<Result<App, CanvasAppError>> {
  let preparedExecutionBootstrap: PreparedExecutionBootstrap | undefined;
  if (selected !== undefined && opts?.execution !== undefined) {
    const local = await prepareLocalExecution(selected.bootstrapUrl, opts, opts.execution, bundler);
    if (!local.ok) return err(local.error);
    preparedExecutionBootstrap = local.value.bootstrap;
    opts = local.value.options;
    bundler = local.value.bundler;
  }
  const rendering = await constructBrowserRendering(
    canvas,
    opts,
    bundler,
    preparedExecutionBootstrap,
  );
  if (!rendering.ok) return err(rendering.error);
  const { renderer, assets, assetAssembly } = rendering.value;
  // App owns the optional capture capability and its frame transaction.
  let rhiDebug = rendering.value.rhiDebug;
  const cleanupRhiDebugHost = (): void => {
    const debug = rhiDebug;
    rhiDebug = undefined;
    releaseRhiDebugHost(debug);
  };
  const rhiCapture = rhiDebug?.capture;

  let debugDraw: DebugDrawSource | undefined;

  // The canvas form owns world lifetime, in contrast to the assemble form
  // where the host owns it.
  const world = new World(opts?.time !== undefined ? { time: opts.time } : {});
  const { levelServicePlugin, stageLocalAppLevels } = await import('./levels-entry');
  const localLevels = stageLocalAppLevels(world, assets, renderer);
  const physics = opts?.startup?.settings.simulation?.physics;
  if (physics !== undefined) setPendingPhysicsStartupOptions(world, physics);
  const frameInspection = createFrameInspectionRef();

  const optionalPlugins = preparedExecutionBootstrap?.optionalPlugins ?? opts?.optionalPlugins;
  const { handle: inputHandle, backend: inputBackend } =
    optionalPlugins?.input === false
      ? { handle: undefined, backend: undefined }
      : acquireAppInput(canvas, opts);
  let pluginContext: Context;
  const ownedAppFibers: Fiber[] = [];
  const runtimePacks = await browserRuntimePacks(
    preparedExecutionBootstrap?.runtimePacks ?? opts?.runtimePacks,
  );
  const disposeAppContext = async (): Promise<void> => {
    localLevels.owner.stopRequests();
    try {
      if (opts?.context === undefined) {
        await pluginContext.fiber.dispose();
        return;
      }
      await disposeFibersInReverse(ownedAppFibers);
    } finally {
      runtimePacks.dispose();
      opts?.execution?.bootstrapPort?.close();
    }
  };
  const installAppPlugin = async (plugin: Plugin): Promise<Fiber> => {
    const fiber = await pluginContext.plugin(plugin);
    if (opts?.context !== undefined) ownedAppFibers.push(fiber);
    return fiber;
  };
  const profile = buildLocalBrowserProfile({
    canvas,
    opts,
    bundler,
    preparedExecutionBootstrap,
    rendering: rendering.value,
    localLevels,
    levelServicePlugin,
    optionalPlugins,
    inputBackend,
    inputHandle,
    runtimePacksOptions: runtimePacks.options,
    cleanupRhiDebugHost,
    onDebugDrawReady: (value: DebugDrawSource) => {
      debugDraw = value;
    },
  });
  try {
    pluginContext = await activateAppPluginContext(world, profile, opts?.context, ownedAppFibers);
  } catch (cause) {
    localLevels.owner.stopRequests();
    opts?.execution?.bootstrapPort?.close();
    cleanupRhiDebugHost();
    assetAssembly?.dispose();
    runtimePacks.dispose();
    await disposeFibersInReverse(ownedAppFibers);
    return err(pluginActivationError(cause));
  }
  const rootActivation = await activateBootstrapRoot(
    pluginContext,
    preparedExecutionBootstrap,
    opts,
    ownedAppFibers,
    disposeAppContext,
  );
  if (!rootActivation.ok) return err(rootActivation.error);
  const audioBackend = pluginContext.get('audio');
  const executionControl = createBrowserExecutionControl(
    selected?.context,
    world,
    frameInspection,
    audioBackend,
    renderer,
  );
  const pluginProjection = createPluginProjectionBridge();
  let releaseBrowserBridge: (() => void) | undefined;
  (globalThis as { __forgeaxPluginProjection?: PluginProjectionBridge }).__forgeaxPluginProjection =
    pluginProjection;
  const remoteHandle =
    bundler?.remoteServe === true
      ? await startRemoteServer(
          world,
          renderer,
          assets,
          rhiCapture,
          opts?.profiler,
          executionControl,
          pluginContext,
          runtimePacks.options?.imports,
          pluginProjection,
        )
      : undefined;
  if (remoteHandle !== undefined) await installAppPlugin(remoteServerPlugin(remoteHandle));

  const platform = await installBrowserPlatform(canvas, opts?.platform, installAppPlugin);
  if (!platform.ok) {
    await disposeAppContext();
    return err(platform.error);
  }

  const buildArgs: BuildAppArgs = {
    localLevels,
    platform: platform.value,
    installAppPlugin,
    renderer,
    assets,
    world,
    pluginContext,
    disposePluginContext: disposeAppContext,
    onTerminal: () => releaseBrowserBridge?.(),
    executionControl,
    frameInspection,
    geometryLane: opts?.execution?.diagnostics?.geometryLane,
    onFrameSubmitted: (event) => {
      opts?.configurationObserver?.('submitted', event);
      publishBrowserFrameSubmitted(canvas, event);
    },
    onFrameCompleted: (event) => {
      opts?.configurationObserver?.('completed', event);
      publishBrowserFrameCompleted(canvas, event);
      opts?.onFrameCompleted?.(event);
    },
    inputBackend,
    wireOnLockErrorDispatch:
      inputHandle === undefined
        ? undefined
        : (dispatch: (err: AppError) => void) => {
            inputHandle.setOnErrorDispatch(dispatch);
          },
    audioBackend,
    silenceUnhandledErrors: opts?.silenceUnhandledErrors,
    sceneAdmission: opts?.sceneAdmission,
    profiler: opts?.profiler,
    rhiCapture,
    debugDraw,
    remoteHandle,
  };

  resetBrowserFrameProgress(canvas);
  await installAppPlugin(browserFrameSignalPlugin(canvas, renderer));
  const built = await buildApp(buildArgs);
  if (!built.ok) {
    await disposeAppContext();
    return built;
  }
  await attachBrowserRemoteBridgeIfConfigured(
    bundler,
    built.value,
    pluginProjection,
    rhiCapture,
    opts,
    installAppPlugin,
    (release) => {
      releaseBrowserBridge = release;
    },
  );
  if (rhiDebug !== undefined) publishRhiDebugHost(rhiDebug);
  return built;
}

/** The same structured diagnostics apply when the selected realm stays local. */
function withLocalExecutionDiagnostics(
  opts: CreateAppOptions,
  execution: CreateAppExecution,
  prepared: PreparedExecutionBootstrap,
): CreateAppOptions {
  const diagnostics = execution.diagnostics;
  let next: CreateAppOptions = opts;
  if (diagnostics?.shadowWorkload === true) next = { ...next, shadowWorkload: true };
  if (
    diagnostics?.profiler === true &&
    next.profiler === undefined &&
    prepared.createProfiler !== undefined
  ) {
    next = { ...next, profiler: prepared.createProfiler() };
  }
  if (diagnostics?.gpuPassTiming !== undefined)
    next = { ...next, gpuPassTiming: diagnostics.gpuPassTiming };
  return next;
}

type CreateAppExecution = NonNullable<CreateAppOptions['execution']>;

/** A selected local realm runs the bootstrap module in this App's own World. */
async function prepareLocalExecution(
  bootstrapUrl: string,
  opts: ConfiguredAppOptions,
  execution: CreateAppExecution,
  bundler: AppHostAdapter | undefined,
): Promise<
  Result<
    {
      readonly bootstrap: PreparedExecutionBootstrap;
      readonly options: ConfiguredAppOptions;
      readonly bundler: AppHostAdapter | undefined;
    },
    AppError
  >
> {
  const prepared = await prepareBootstrapEntry(
    bootstrapUrl,
    execution.bootstrapData,
    execution.localBootstrap,
    opts.startup,
  );
  if (!prepared.ok) return err(prepared.error);
  prepared.value.installRhiDebug?.();
  prepared.value.installTerrainRender?.();
  const options = withLocalExecutionDiagnostics(opts, execution, prepared.value);
  const runtimeBinding = options.execution?.assetCatalog?.runtimeBinding;
  return ok({
    bootstrap: prepared.value,
    options,
    bundler:
      runtimeBinding === undefined
        ? bundler
        : { ...bundler, importTransport: createDevImportTransport(runtimeBinding) },
  });
}

// CreateAppOptions stops `extends RendererOptions`, so the RHI escape hatch
// and renderer policies are forwarded explicitly. An empty {} keeps
// createRenderer on its default path.
function rendererOptionsFor(
  opts: ConfiguredAppOptions | undefined,
  preparedExecutionBootstrap: PreparedExecutionBootstrap | undefined,
): import('@forgeax/engine-render').RendererOptions {
  const features = preparedExecutionBootstrap?.features ?? opts?.features;
  const ssrIdentity = preparedExecutionBootstrap?.ssrIdentity ?? opts?.ssrIdentity;
  return {
    ...rendererStartupFields(opts, RENDER_HOST_FIELDS),
    ...rendererStartupFields(opts, [
      'profiler',
      'standardProfile',
      'viewportOutput',
      'featureTextureReadbackBudgetBytes',
      'gpuDeviceObserver',
      'deviceFaults',
      'shadowWorkload',
      'gpuPassTiming',
      'captureReflectionFallbackReadback',
    ]),
    ...(opts?.sceneMaxRenderShortSide === undefined
      ? {}
      : { maxRenderShortSide: opts.sceneMaxRenderShortSide }),
    ...(features === undefined ? {} : { features }),
    ...(ssrIdentity === undefined ? {} : { ssrIdentity }),
  };
}

type RhiDebugGlobal = {
  captureFrame(
    options?: CaptureFrameOptions,
    onSubmitted?: () => void,
  ): ReturnType<RhiCapture['captureFrame']>;
};

/** The optional recorder attachment and the capture entry App publishes for it. */
interface RhiDebugHost {
  readonly attachment: RecorderAttachment;
  readonly capture: RhiCapture;
  readonly global: RhiDebugGlobal;
}

/** Expose the capture entry of an attached recorder. */
function rhiDebugHostFor(attachment: RecorderAttachment): RhiDebugHost {
  const capture = createRhiCapture(attachment);
  const global: RhiDebugGlobal = {
    async captureFrame(options, onSubmitted) {
      const release =
        onSubmitted === undefined ? undefined : subscribeRhiCaptureSubmitted(capture, onSubmitted);
      try {
        return await capture.captureFrame(options);
      } finally {
        release?.();
      }
    },
  };
  markRendererBootstrapStage('rhi-debug-attached');
  return { attachment, capture, global };
}

function releaseRhiDebugHost(debug: RhiDebugHost | undefined): void {
  const host = globalThis as { __forgeax?: RhiDebugGlobal };
  const global = debug === undefined ? undefined : debug.global;
  if (host.__forgeax === global) delete host.__forgeax;
  if (debug !== undefined) void debug.attachment.dispose();
}

function publishRhiDebugHost(debug: RhiDebugHost): void {
  (globalThis as { __forgeax?: RhiDebugGlobal }).__forgeax = debug.global;
}

interface BrowserRendererHost {
  readonly renderer: Renderer;
  readonly debugDrawHost: RendererHostAssembly['debugDrawHost'];
  readonly featureHost: RenderFeatureHost;
  readonly assets: AssetRegistry | undefined;
}

interface BrowserRendering extends BrowserRendererHost {
  readonly assetAssembly: AssetRuntimeAssembly | undefined;
  readonly rhiDebug: RhiDebugHost | undefined;
}

async function constructKernelBrowserHostWithBootstrap(
  canvas: HTMLCanvasElement,
  rendererOpts: import('@forgeax/engine-render').RendererOptions,
  bundler: BundlerOptions | undefined,
  preparedExecutionBootstrap: PreparedExecutionBootstrap | undefined,
  assets: AssetRegistry | undefined,
  canvasPixelRatio: number | undefined,
  water: AppWater | undefined,
  gpuDeviceObserver?: Parameters<typeof constructKernelBrowserRendererHost>[4],
  assetDecoderContributions?: Parameters<typeof constructKernelBrowserRendererHost>[6],
  startup?: EngineStartupPlan,
  renderPlugins?: Parameters<typeof constructKernelBrowserRendererHost>[7],
  targetCapabilities?: Parameters<typeof constructKernelBrowserRendererHost>[8],
): Promise<Result<BrowserRendererHost, EngineEnvironmentError>> {
  markRendererBootstrapStage('renderer-host-start');
  const host = await constructKernelBrowserRendererHost(
    canvas,
    rendererOpts,
    bundler,
    assets,
    gpuDeviceObserver,
    water?.kernel,
    assetDecoderContributions,
    renderPlugins,
    targetCapabilities,
  );
  if (!host.ok) {
    markRendererBootstrapStage('renderer-host-failed', {
      message: host.error.message,
    });
    return host;
  }
  try {
    syncRendererStartupProfileForBackend(host.value.renderer, startup);
    if (rendererOpts.standardProfile?.quality === undefined) {
      await preparedExecutionBootstrap?.configureRenderer?.(host.value.renderer);
    }
    refreshCanvasDeviceLimit(canvas, host.value.renderer, canvasPixelRatio);
    markRendererBootstrapStage('renderer-initialized');
    return host;
  } catch (cause: unknown) {
    await host.value.renderer.dispose();
    markRendererBootstrapStage('renderer-host-failed', {
      message: cause instanceof Error ? cause.message : String(cause),
    });
    if (cause instanceof EngineEnvironmentError) return err(cause);
    const detail = cause instanceof Error ? cause : new Error(String(cause));
    return err(
      new EngineEnvironmentError('kernel compat renderer bootstrap failed', {
        webgpuError: detail,
      }),
    );
  }
}

type GpuDeviceObserver = NonNullable<
  import('@forgeax/engine-render').RendererOptions['gpuDeviceObserver']
>;

/** The App recorder sees the device first, then the observer the host passed in. */
function observeBoth(
  recorder: GpuDeviceObserver | undefined,
  host: GpuDeviceObserver | undefined,
): GpuDeviceObserver | undefined {
  if (recorder === undefined || host === undefined) return recorder ?? host;
  return {
    async deviceCreated(device) {
      await recorder.deviceCreated(device);
      await host.deviceCreated(device);
    },
    frameSubmitted() {
      recorder.frameSubmitted?.();
      host.frameSubmitted?.();
    },
    deviceRetired(reason) {
      recorder.deviceRetired?.(reason);
      host.deviceRetired?.(reason);
    },
    // Where no device exists either side may ask for the journal; both then read the same one.
    ...(recorder.journalBudgetBytes === undefined && host.journalBudgetBytes === undefined
      ? {}
      : {
          journalBudgetBytes: Math.max(
            recorder.journalBudgetBytes ?? 0,
            host.journalBudgetBytes ?? 0,
          ),
        }),
    journalCreated(read) {
      recorder.journalCreated?.(read);
      host.journalCreated?.(read);
    },
  };
}

/** Renderer realm: renderer options, optional recorder, renderer host and asset runtime. */
async function constructBrowserRendering(
  canvas: HTMLCanvasElement,
  opts: ConfiguredAppOptions | undefined,
  bundler: AppHostAdapter | undefined,
  preparedExecutionBootstrap: PreparedExecutionBootstrap | undefined,
): Promise<Result<BrowserRendering, CanvasAppError>> {
  const rendererOpts = rendererOptionsFor(opts, preparedExecutionBootstrap);
  // The host explicitly supplies this optional capability. Tool adapters own
  // the decision to make it available; renderer lifecycle remains here.
  let rhiDebug: RhiDebugHost | undefined;
  // A kernel that owns its device is recorded at the WebGPU device it reports: its own, or on
  // WebGL2 its WebGPU twin's. On WebGL2 with no WebGPU on the host the capture is the kernel's
  // call journal.
  const deviceRecorder =
    bundler?.attachGpuDeviceRecorder !== undefined
      ? createKernelDeviceRecorder(
          () => canvas.getContext('webgpu') ?? undefined,
          bundler.attachGpuDeviceRecorder,
        )
      : undefined;
  const decoderMode = preparedExecutionBootstrap?.assetDecoderMode ?? opts?.assetDecoderMode;
  const assetDecoders = preparedExecutionBootstrap?.assetDecoders ?? opts?.assetDecoders;
  const explicitDecoderSubset = decoderMode === 'explicit' ? (assetDecoders ?? []) : undefined;
  const host = await constructKernelBrowserHostWithBootstrap(
    canvas,
    rendererOpts,
    bundler,
    preparedExecutionBootstrap,
    opts?.assets,
    opts?.canvasPixelRatio,
    appWaterFor(opts, preparedExecutionBootstrap),
    observeBoth(deviceRecorder?.observer, rendererOpts.gpuDeviceObserver),
    explicitDecoderSubset,
    opts?.startup,
    preparedExecutionBootstrap?.renderPlugins ?? opts?.renderPlugins,
    preparedExecutionBootstrap?.targetCapabilities ?? opts?.targetCapabilities,
  );
  if (deviceRecorder?.attached() === true) rhiDebug = rhiDebugHostFor(deviceRecorder.attachment);
  if (!host.ok) {
    releaseRhiDebugHost(rhiDebug);
    return err(host.error);
  }
  const assembled = assembleBrowserAssets(host.value.assets, opts, preparedExecutionBootstrap);
  if (!assembled.ok) {
    releaseRhiDebugHost(rhiDebug);
    await host.value.renderer.dispose();
    return err(assembled.error);
  }
  const assetAssembly = assembled.value;
  return ok({
    ...host.value,
    assets: assetAssembly === undefined ? host.value.assets : assetAssembly.registry,
    assetAssembly,
    rhiDebug,
  });
}

/** An App-owned asset runtime is assembled only when some asset source is requested. */
function assembleBrowserAssets(
  rendererAssets: AssetRegistry | undefined,
  opts: CreateAppOptions | undefined,
  preparedExecutionBootstrap?: PreparedExecutionBootstrap,
): ReturnType<typeof createAssetRuntimeAssembly> | Result<undefined, never> {
  const executionCatalog = opts?.execution?.assetCatalog;
  const catalogSource =
    opts?.assetCatalog ??
    (executionCatalog === undefined
      ? undefined
      : createCatalogSource({
          url: executionCatalog.url,
          ...(executionCatalog.expectedScope === undefined
            ? {}
            : { expectedScope: executionCatalog.expectedScope }),
        }));
  const runtimeBinding = opts?.assetRuntimeBinding ?? executionCatalog?.runtimeBinding;
  const assetDecoders = preparedExecutionBootstrap?.assetDecoders ?? opts?.assetDecoders;
  const assetDecoderMode = preparedExecutionBootstrap?.assetDecoderMode ?? opts?.assetDecoderMode;
  const requiredDecoderKinds =
    preparedExecutionBootstrap?.requiredAssetDecoderKinds ?? opts?.requiredAssetDecoderKinds;
  const assetAssemblyRequested =
    rendererAssets !== undefined ||
    opts?.assets !== undefined ||
    catalogSource !== undefined ||
    assetDecoders !== undefined ||
    assetDecoderMode !== undefined ||
    requiredDecoderKinds !== undefined ||
    opts?.pluginPrograms !== undefined ||
    opts?.runtimePacks !== undefined ||
    runtimeBinding !== undefined;
  if (!assetAssemblyRequested) return ok(undefined);
  return createAssetRuntimeAssembly(rendererAssets, {
    ...(opts?.assets === undefined ? {} : { registry: opts.assets }),
    ...(catalogSource === undefined ? {} : { catalogSource }),
    ...(assetDecoders === undefined ? {} : { decoderContributions: assetDecoders }),
    ...(assetDecoderMode === undefined ? {} : { decoderMode: assetDecoderMode }),
    ...(requiredDecoderKinds === undefined ? {} : { requiredDecoderKinds }),
    ...(runtimeBinding === undefined ? {} : { runtimeBinding }),
  });
}

// A normal canvas app owns its browser acquisition. An embedding host that
// shares this physical canvas with another world supplies its routed view via
// opts.input; createApp then consumes that one boundary instead of attaching a
// second listener set. The host owns the supplied backend's lifetime.
function acquireAppInput(
  canvas: HTMLCanvasElement,
  opts: CreateAppOptions | undefined,
): { readonly handle: InputAttachHandle | undefined; readonly backend: InputBackend | undefined } {
  if (opts?.input !== undefined) return { handle: undefined, backend: opts.input };
  const handle = attachInputAuto(canvas, opts);
  return { handle, backend: handle.backend };
}

/** Host-realm services the profile provides before user plugins. */
function browserHostServicePlugins(
  opts: ConfiguredAppOptions | undefined,
  adapter: AppHostAdapter | undefined,
  optionalPlugins?: import('./types').AppOptionalPlugins,
  preparedExecutionBootstrap?: PreparedExecutionBootstrap,
): Plugin[] {
  const plugins: Plugin[] = [];
  if (
    optionalPlugins?.audio !== false &&
    (adapter?.createHostAudio !== undefined ||
      opts?.execution?.createHostAudio !== undefined ||
      opts?.startup?.settings.audio !== undefined)
  )
    plugins.push({
      name: 'execution-host-audio',
      provide: 'audio',
      apply(ctx: Context) {
        const consumer = createAppHostAudio(opts, adapter);
        ctx.effect(() => () => consumer.dispose(), 'execution/host-audio');
        const factory =
          (preparedExecutionBootstrap?.createAudioBackend as
            | ((options: unknown) => AudioBackend)
            | undefined) ??
          (getAudioHostHooks()?.createAudioIntentBackend as
            | ((options: unknown) => AudioBackend)
            | undefined);
        if (factory === undefined) return;
        ctx.provide(
          'audio',
          factory({
            ...opts?.startup?.settings.audio?.publication,
            emit: (intent: Parameters<typeof consumer.consume>[0]) => consumer.consume(intent),
            state: () => consumer.state(),
          }),
        );
      },
    });
  const localProfiler = opts?.profiler;
  if (localProfiler !== undefined && opts?.context === undefined)
    plugins.push({
      name: 'app-profiler',
      provide: 'profiler',
      apply(ctx: Context) {
        ctx.provide('profiler', localProfiler);
      },
    });
  return plugins;
}

/** Water, like the user plugins, comes from the local options or from the prepared bootstrap. */
function appWaterFor(
  opts: CreateAppOptions | undefined,
  preparedExecutionBootstrap: PreparedExecutionBootstrap | undefined,
): AppWater | undefined {
  return preparedExecutionBootstrap === undefined ? opts?.water : preparedExecutionBootstrap.water;
}

/** User plugins come from the local options, or from the prepared bootstrap module. */
function browserUserPlugins(
  canvas: HTMLCanvasElement,
  renderer: Renderer,
  opts: ConfiguredAppOptions | undefined,
  preparedExecutionBootstrap: PreparedExecutionBootstrap | undefined,
  inputBackend: InputBackend | undefined,
): readonly Plugin[] {
  if (preparedExecutionBootstrap === undefined) return opts?.plugins ?? [];
  opts?.bindLocalConfigurationRenderer?.(renderer);
  return [
    executionBootstrapHostPlugin(
      {
        canvas,
        drawingBufferSize: () => ({ width: canvas.width, height: canvas.height }),
        renderTargets: renderer,
        ...(opts?.configurationControl === undefined
          ? {}
          : { configuration: opts.configurationControl }),
        ...(opts?.execution?.bootstrapPort === undefined
          ? {}
          : { port: opts.execution.bootstrapPort }),
        setPointerLockAllowed: (allowed) => inputBackend?.setPointerLockAllowed?.(allowed),
      },
      renderer,
    ),
    ...(preparedExecutionBootstrap.plugins ?? []),
  ];
}

function canvasDeviceLimitPlugin(
  canvas: HTMLCanvasElement,
  renderer: Renderer,
  pixelRatio: number | undefined,
): Plugin {
  return {
    name: 'canvas-device-limit',
    apply(ctx: Context) {
      ctx.effect(
        () => observeCanvasDeviceLimit(canvas, renderer, pixelRatio),
        'app/canvas-device-limit',
      );
    },
  };
}

/** Own a fresh World context, or install into the borrowed one and record the owned Fibers. */
async function activateAppPluginContext(
  world: World,
  profile: readonly Plugin[],
  borrowed: Context | undefined,
  ownedAppFibers: Fiber[],
): Promise<Context> {
  if (borrowed === undefined) return createWorldContext(world, profile);
  ownedAppFibers.push(await borrowed.plugin(worldPlugin(world)));
  for (const plugin of profile) ownedAppFibers.push(await borrowed.plugin(plugin));
  return borrowed;
}

async function disposeFibersInReverse(fibers: Fiber[]): Promise<void> {
  for (const fiber of fibers.reverse()) await fiber.dispose();
}

function pluginActivationError(cause: unknown): AppError {
  return makeAppError('app-plugin-activation-failed', { cause });
}

/** Activate the prepared bootstrap root; a failure releases the whole App context. */
async function activateBootstrapRoot(
  pluginContext: Context,
  preparedExecutionBootstrap: PreparedExecutionBootstrap | undefined,
  opts: CreateAppOptions | undefined,
  ownedAppFibers: Fiber[],
  disposeAppContext: () => Promise<void>,
): Promise<Result<void, AppError>> {
  if (!preparedExecutionBootstrap?.root) return ok(undefined);
  try {
    const root = await activateExecutionRoot(pluginContext, preparedExecutionBootstrap.root, {
      ...(opts?.execution?.startupTimeoutMs === undefined
        ? {}
        : { timeoutMs: opts.execution.startupTimeoutMs }),
    });
    ownedAppFibers.push(root.fiber);
    return ok(undefined);
  } catch (cause) {
    let failure = cause;
    try {
      await disposeAppContext();
    } catch (cleanup) {
      failure = { activation: cause, cleanup };
    }
    return err(pluginActivationError(failure));
  }
}

function createBrowserExecutionControl(
  executionContext: BrowserExecutionContext | undefined,
  world: World,
  frameInspection: FrameInspectionRef,
  audioBackend: AudioBackend | undefined,
  renderer: Renderer,
): LocalExecutionControl {
  return makeLocalExecutionControl(
    world,
    audioBackend,
    frameInspection,
    executionContext,
    renderer,
  );
}

/** A supplied platform stays host-owned; the default browser platform is App-owned. */
async function installBrowserPlatform(
  canvas: HTMLCanvasElement,
  supplied: Platform | undefined,
  installAppPlugin: (plugin: Plugin) => Promise<Fiber>,
): Promise<Result<Platform, AppError>> {
  if (supplied !== undefined) return ok(supplied);
  const platformResult = createBrowserPlatform(canvas);
  if (!platformResult.ok)
    return err(
      new AppError({
        code: 'app-system-update-failed',
        expected: 'native browser host facts and frame scheduling are available',
        hint: 'inspect detail.cause and restore the canvas Window before creating the App',
        detail: { cause: platformResult.error },
      }),
    );
  const platform = platformResult.value;
  await installAppPlugin({
    name: 'browser-platform',
    apply(ctx) {
      ctx.effect(() => () => platform.dispose());
    },
  });
  return ok(platform);
}

function browserFrameSignalPlugin(canvas: HTMLCanvasElement, renderer: Renderer): Plugin {
  return {
    name: 'forgeax:browser-frame-signal',
    apply(ctx) {
      ctx.effect(() => {
        const unsubscribe = renderer.subscribe((event) => {
          if (event.kind === 'error' && renderer.state() !== 'alive')
            resetBrowserFrameProgress(canvas);
        });
        return () => {
          unsubscribe();
          resetBrowserFrameProgress(canvas);
        };
      });
    },
  };
}

function browserRemoteBridgePlugin(
  bridgeAdapter: BrowserRemoteBridgeAdapter,
  app: App,
  pluginProjection: PluginProjectionBridge,
  rhiCapture: RhiCapture | undefined,
  opts: CreateAppOptions | undefined,
  ownRelease: (release: () => void) => void,
): Plugin {
  return {
    name: 'browser-remote-bridge',
    inject: ['world', 'renderer', 'assets'],
    async apply(ctx) {
      if (ctx.renderer === undefined || ctx.assets === undefined)
        throw new Error('browser remote bridge requires renderer and assets services');
      let released = false;
      const rawRelease = await bridgeAdapter.installLocalBridge({
        world: ctx.world,
        renderer: ctx.renderer,
        assets: ctx.assets,
        runtimeModule: engineRuntimeModule,
        ...(rhiCapture !== undefined ? { rhiCapture } : {}),
        plugins: pluginProjection,
        simulation: app,
        ...(opts?.profiler !== undefined ? { profiler: opts.profiler } : {}),
        execution: app.execution,
        port: bridgeAdapter.port,
      });
      const release = () => {
        if (released) return;
        released = true;
        rawRelease();
      };
      ownRelease(release);
      bridgeAdapter.registerDispose(release);
      ctx.effect(() => release, 'remote/browser-bridge');
    },
  };
}

function createPluginProjectionBridge(): PluginProjectionBridge {
  const bridge: PluginProjectionBridge = {
    inspect: () =>
      bridge.current?.inspect() ?? {
        desired: [],
        live: [],
        liveState: 'unavailable',
      },
  };
  return bridge;
}
