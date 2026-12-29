// App contracts for explicit host assembly and browser construction.
//
// AI users: see packages/app/src/index.ts for the public surface and
// packages/app/src/app-assembly.ts for the runtime implementation.
//
// M1 (this milestone) ships the skeleton: interfaces are final-shape, but
// start / stop / pause / resume / onError on the returned App are stubs
// that return Result.ok(undefined) and a no-op unsubscribe. The rAF main
// loop, dt clamp, error fan-out, and input attach internals land in
// later milestones (M2..M5 per plan-strategy section 7).

import type { AnimationPlaybackOptions } from '@forgeax/engine-animation';
import type { AssetRegistry, CatalogSource } from '@forgeax/engine-assets-runtime';
import type { AudioBackend } from '@forgeax/engine-audio';
import type { TimePolicy, World } from '@forgeax/engine-ecs';
import type { InputBackend } from '@forgeax/engine-input';
import type { PhysicsWorld } from '@forgeax/engine-physics';
import type { Platform } from '@forgeax/engine-platform';
import type { Context, Plugin, PluginPrograms } from '@forgeax/engine-plugin';
import type { Profiler } from '@forgeax/engine-profiler';
import type {
  GpuPassTimingOptions,
  InstallReceivedWorldSystems,
  OutputColorSpace,
  RenderError,
  Renderer,
  RendererOptions,
  RenderFeature,
  RenderProfile,
  SsrAdmissionIdentity,
  ViewportOutputExtension,
} from '@forgeax/engine-render';
import type { DebugDrawSource } from '@forgeax/engine-render/debug-draw';
import type { BundlerOptions as RenderBundlerOptions } from '@forgeax/engine-render/internal/host-contract';
import type { CreateKernelSurfaceSubsystem } from '@forgeax/engine-render/kernel';
import type { RecorderAttachment } from '@forgeax/engine-rhi-debug';
import type { EngineEnvironmentError } from '@forgeax/engine-runtime';
import type {
  AssetDecoderContributionRef,
  Result,
  RuntimeAssetBinding,
} from '@forgeax/engine-types';
import type { RhiError } from '@forgeax/engine-types/internal/rhi';

import type { AssetDecoderSelectionMode, AssetRuntimeAssemblyError } from './asset-runtime-core';
import type { AppError, AppErrorCode } from './errors';
import type { ExecutionControl, ExecutionOptions } from './execution';
import type {
  BrowserExecutionBridgeDeps,
  BrowserRemoteBridgeDeps,
} from './internal/browser-remote-bridge';
import type { InputAttachOptions } from './internal/input-attach';
import type { RhiCapture } from './internal/rhi-capture';
import type { AppObservation } from './observation';
import type { RuntimePackOptions } from './runtime-packs.js';

// Re-export AppError + AppErrorCode (the canonical SSOT lives in
// `./errors`). Pre-M5 (M1..M4) referenced these as type-only declarations
// inside this file; M5 collapses to the single SSOT in `./errors.ts` per
// plan-strategy section 7 + research section 2.7.
export type { AppError, AppErrorCode };

/**
 * Structured error union surfaced through the App `onError` fan-out + the
 * assemble-form construction Result. Derived from the `Renderer.onError`
 * channel contract `RendererError` (feat-20260704-runtime-tier1-decomposition
 * M2 / w14 / D-4) so a runtime-layer error fanned out by the renderer (e.g.
 * `'equirect-projection-failed'`) reaches host App listeners verbatim, plus the
 * App-layer `AppError`. `RendererError` = `RhiError | RenderError |
 * AssetRuntimeError | SkinError | PostProcessError`, so this equals the
 * pre-decomposition `AppError | RhiError | RuntimeError | PostProcessError`
 * exactly (RuntimeError was RenderError | AssetRuntimeError | SkinError). AI
 * users `switch (err.code)` over the union: the disjoint `AppErrorCode` /
 * `RhiErrorCode` / per-cluster `*ErrorCode` / `PostProcessErrorCode` literal
 * sets let TS narrow each arm to the concrete class.
 */
export type AppDispatchError = AppError | RenderError;

/** Whether the current frame admits the App's source scene or only its screen UI. */
export type SceneAdmission = 'scene' | 'ui-only';

/**
 * Stable frame-loop phase vocabulary for opt-in performance diagnostics.
 *
 * Local and Worker execution record these phases through the same optional
 * Profiler capability. When omitted, the frame loop keeps its normal path and
 * does not allocate capture records.
 */
export const APP_PHASE_CATALOG = [
  'frame-total',
  'scene-admission',
  'world-update-primary',
  'renderer-draw',
  'host-frame',
  'engine-update',
  'kernel-wait',
  'host-audio',
] as const;

/**
 * Options for createApp({ platform, renderer, world, ... }).
 *
 * Field semantics (final shape -- runtime use lands in M2..M5):
 *   - renderer: caller-owned Renderer (host already invoked createRenderer).
 *   - world:    caller-owned World (host already invoked new World()).
 *   - input:    InputBackend handle the host-side attached. When omitted the
 *               assemble entry skips input attach (caller manages input).
 *   - silenceUnhandledErrors: when true, suppresses the console.error
 *               fallback inside the error fan-out (M4).
 */
export interface AppAssembleArgs {
  /** Borrowed native host. App releases its frame and event leases, not this host. */
  readonly platform: Platform;
  readonly renderer: Renderer;
  /** Explicitly start the optional Node remote server during host assembly. */
  readonly remoteServe?: boolean;
  /** Host-owned asset catalogue paired with the renderer construction. */
  readonly assets?: AssetRegistry;
  /** Explicit catalog projection for this Registry. */
  readonly assetCatalog?: CatalogSource;
  /** Explicit owner decoder contributions; no app-side decoder discovery is performed. */
  readonly assetDecoders?: readonly AssetDecoderContributionRef[];
  /**
   * `'extend'` (default) prepends default 3D decoders before `assetDecoders`.
   * `'explicit'` installs only `assetDecoders ?? []` without pulling default optional domains.
   */
  readonly assetDecoderMode?: AssetDecoderSelectionMode;
  /** Asset kinds that must be decodable before replacing a live catalog publication. */
  readonly requiredAssetDecoderKinds?: readonly string[];
  /** Program definitions owned by this realm's existing asset provider. */
  readonly pluginPrograms?: PluginPrograms;
  /** Opt-in producer; construct realm-bound hosts/imports inside an execution bootstrap when used. */
  readonly runtimePacks?: RuntimePackOptions;
  /** Optional runtime scope that supplies the catalog URL and generation fence. */
  readonly assetRuntimeBinding?: RuntimeAssetBinding;
  readonly world: World;
  /** Unified plugin list (M1 feat-20260623-plugin-system-unify-build-world-protocol). */
  readonly plugins?: readonly Plugin[];
  readonly silenceUnhandledErrors?: boolean;
  /** Source-realm admission, sampled after update; UI-only preserves pending scene edits. */
  readonly sceneAdmission?: () => SceneAdmission;
  /** Explicit profiler capability shared by the host and renderer. */
  readonly profiler?: Profiler;
  /** Host recorder capability paired with the supplied renderer's instrumentation. */
  readonly rhiCapture?: RhiCapture;
  /** Same receipt projection used by the browser Host startup owner. */
  readonly onFrameSubmitted?: import('./app-assembly').BuildAppArgs['onFrameSubmitted'];
  readonly onFrameCompleted?: import('./app-assembly').BuildAppArgs['onFrameCompleted'];
}

/** Effective physical canvas size transported to an Engine Worker frame. */
export interface CanvasDrawingBufferSize {
  readonly width: number;
  readonly height: number;
}

/**
 * Water for an App: `appWater` of `@forgeax/engine/water/app`. An App without it loads no water
 * module, draws no water and refuses water content.
 */
export interface AppWater {
  /** The World install, with its fluid impulse route when a render Worker steps the fluid. */
  readonly plugin: (options: { readonly fluidImpulses?: 'publish' }) => Plugin;
  /** What a kernel render host draws and simulates for water. */
  readonly kernel: CreateKernelSurfaceSubsystem;
  /** Features an Engine Worker publishes when a render Worker owns the Renderer. */
  readonly sourceFeatures: () => readonly RenderFeature<unknown>[];
  /** The reconcile a render Worker runs on the World it receives. */
  readonly receivedWorld: InstallReceivedWorldSystems;
}

/**
 * Options for createApp(canvas, opts?, bundler?) from @forgeax/engine/app/browser.
 *
 * feat-20260608-create-app-param-surface-trim / M2 / D-3: self-describing
 * surface -- no longer `extends RendererOptions`. The 7 app-only fields
 * (input / audio / physics / silenceUnhandledErrors) plus the RHI escape-hatch
 * field (rhi) are
 * listed inline, so IDE autocomplete shows AI users a clean surface
 * without inheriting now-disallowed slots like clearColor (M1, on Camera)
 * and shaderManifestUrl (M2, on BundlerOptions / 3rd arg). The escape
 * hatches stay discoverable for the RHI debugging path (charter P1 -- not
 * default noise, but reachable when the AI user scrolls the type).
 */
/** Optional runtime plugin capabilities controlled by callers or build closure. */
export interface AppOptionalPlugins {
  readonly audio?: boolean;
  readonly animation?: boolean;
  readonly input?: boolean;
  readonly gamepad?: boolean;
  readonly physics?: boolean;
  readonly terrain?: boolean;
  readonly water?: boolean;
  readonly ui?: boolean;
  readonly videoBridge?: boolean;
}

export interface CreateAppOptions extends InputAttachOptions {
  /** Project configuration, resolved before sizing, worker selection or native construction. */
  readonly configuration?: import('./configuration').EngineConfigurationDefinition;
  /** Host facts and scheduling for local execution. */
  readonly platform?: Platform;
  /** Canvas drawing-buffer pixels per CSS pixel. Omitted: mobile short side 720, desktop 1; explicit values override the default. */
  readonly canvasPixelRatio?: number;
  /** Opt into realm-local engine execution. Omission preserves the existing local assembly path. */
  readonly execution?: ExecutionOptions;
  /**
   * Replace WebGPU with the no-op `installWebGpuStub` in the main realm and every
   * execution Worker realm. The Engine keeps its WebGPU path and the profile's
   * caps without GPU work, validation or readback contents; CPU diagnostics only.
   */
  readonly gpuStub?: import('./execution/webgpu-stub').WebGpuStubProfile;
  /** One realm-owned Registry; omitted reuses the Registry created by createRenderer. */
  readonly assets?: AssetRegistry;
  /** Explicit catalog projection for this Registry. */
  readonly assetCatalog?: CatalogSource;
  /** Explicit owner decoder contributions; no app-side decoder discovery is performed. */
  readonly assetDecoders?: readonly AssetDecoderContributionRef[];
  /**
   * `'extend'` (default) prepends default 3D decoders before `assetDecoders`.
   * `'explicit'` installs only `assetDecoders ?? []` without pulling default optional domains.
   */
  readonly assetDecoderMode?: AssetDecoderSelectionMode;
  /** Asset kinds that must be decodable before replacing a live catalog publication. */
  readonly requiredAssetDecoderKinds?: readonly string[];
  /**
   * Composition preset for canvas-form App creation: `'full'` (default 3D preset)
   * or `'core'` (minimal core without animation/audio presets).
   */
  readonly profile?: 'full' | 'core';
  /** Explicitly enable or omit optional runtime plugins; omitted properties keep defaults. */
  readonly optionalPlugins?: AppOptionalPlugins;
  /** Optional animation plugins injected by DevKit or explicit callers. */
  readonly animationPlugins?: readonly Plugin[];
  /** Program definitions owned by this realm's existing asset provider. */
  readonly pluginPrograms?: PluginPrograms;
  /** Opt-in producer; construct realm-bound hosts/imports inside an execution bootstrap when used. */
  readonly runtimePacks?: RuntimePackOptions;
  /** Optional runtime scope that supplies the catalog URL and generation fence. */
  readonly assetRuntimeBinding?: RuntimeAssetBinding;
  /** Producer-owned render features forwarded to the renderer unchanged. */
  readonly features?: readonly RenderFeature<unknown>[];
  /** Demand-driven pure-ESM Cordis render plugins installed on the renderer slot host. */
  readonly renderPlugins?: NonNullable<
    import('@forgeax/engine-runtime').CreateKernelCompatRendererOptions['renderPlugins']
  >;
  /** Target capability set used to prune unsupported plugins (no `'ray-query'` on browser/WeChat). */
  readonly targetCapabilities?: readonly import('@forgeax/engine-plugin/core').TargetCapability[];
  /** Water for this App; with `execution`, the execution bootstrap returns it instead. */
  readonly water?: AppWater;
  /** Standard profile forwarded to the single renderer-owned pipeline. */
  readonly standardProfile?: RenderProfile;
  /**
   * Display output color space (default `'srgb'`). `'display-p3'` falls back to sRGB with a
   * structured report in `renderer.inspect().output.colorSpace` when the canvas cannot present it.
   */
  readonly outputColorSpace?: OutputColorSpace;
  /** Renderer backend preference; see `RendererOptions.renderBackend`. Crosses Worker realms. */
  readonly renderBackend?: import('@forgeax/engine-render').RendererOptions['renderBackend'];
  /** Warm visible GPU picking pipelines in this viewport after first presentation. Default off. */
  readonly viewportHitWarmup?: boolean;
  /** Optional opt-in viewport output / GBuffer visualizer extension. Default omitted (tree-shaken). */
  readonly viewportOutput?: ViewportOutputExtension;
  /** Renderer-owned retained dynamic mesh budget; default 64 MiB, maximum 512 MiB. */
  readonly dynamicGeometryMeshBudgetBytes?: number;
  readonly staticShadowBudgetBytes?: number;
  /** Explicit aggregate budget for receipt-bound feature texture readbacks. */
  readonly featureTextureReadbackBudgetBytes?: number;
  /**
   * Content byte budget of each Engine-created AssetRegistry serving the App World
   * (meshes, textures and other runtime records). Positive safe integer; default 4 GiB.
   * It guards against runaway growth; raise it for scenes with more resident content.
   */
  readonly assetBudgetBytes?: number;
  /**
   * Leading packed mip levels the GPU copy drops from textures that declare
   * `skippableMips: true` (integer 0-32; default 0 keeps every authored level).
   * A per-quality texture memory knob; other textures keep their full chain.
   */
  readonly textureMipSkip?: number;
  /** Optional bounded Render-owned GPU pass facts; this is not frame latency. */
  readonly gpuPassTiming?: GpuPassTimingOptions;
  /**
   * Diagnostic GPU-cost ablation (pixels change; never a quality setting), as an
   * object or the query form `shadow-raster=0,shadow-sampling=0,lights=0.5,post=0,scale=0.5`.
   * Realm-wide; also installs `globalThis.__forgeaxRenderAblation` for devtools.
   * Default off: unset costs one undefined check per hook.
   */
  readonly renderAblation?: import('@forgeax/engine-render').RenderAblation | string;
  /** Default-off receipt-owned CPU shadow workload, without additional GPU operations. */
  readonly shadowWorkload?: boolean;
  /** Exact source/tree/lock/build identity binding for the renderer-owned SSR seam. */
  readonly ssrIdentity?: SsrAdmissionIdentity;
  /** Explicit Render-owned full-frame reflection pixel readback for diagnostics. */
  readonly captureReflectionFallbackReadback?: boolean;
  /** Unified plugin list (M1 feat-20260623-plugin-system-unify-build-world-protocol). */
  readonly plugins?: readonly Plugin[];
  /** Existing Cordis root supplied by a generic host plugin. */
  readonly context?: Context;
  /**
   * A host-owned input backend for this canvas. When supplied, createApp inserts
   * it into the World instead of attaching a second browser listener set. The
   * host retains its lifecycle; this app only consumes snapshots from the view.
   */
  readonly input?: InputBackend;
  /**
   * World-owned time policy supplied to the canvas-form World constructor.
   * Assemble-form callers retain their pre-existing World policy.
   */
  readonly time?: TimePolicy;
  /** Animation-owned cadence forwarded to the local or Engine Worker assembly. */
  readonly animation?: AnimationPlaybackOptions;
  /**
   * When true, suppresses the console.error fallback inside the error
   * fan-out for hosts that prefer total silence (M4 default: false).
   */
  readonly silenceUnhandledErrors?: boolean;
  /** Observes the WebGPU device the renderer's kernel creates; see `RendererOptions`. */
  readonly gpuDeviceObserver?: RendererOptions['gpuDeviceObserver'];
  /** Fixture seam for deterministic device failure tests; see `RendererOptions`. */
  readonly deviceFaults?: RendererOptions['deviceFaults'];
  /** Source-realm admission, sampled after update; UI-only preserves pending scene edits. */
  readonly sceneAdmission?: () => SceneAdmission;
  /** Explicit profiler capability shared by the host and renderer. */
  readonly profiler?: Profiler;
  /** Canvas-form projection after the matching receipt completion callback. */
  readonly onFrameCompleted?: import('./app-assembly').BuildAppArgs['onFrameCompleted'];
}

export type BundlerOptions = RenderBundlerOptions;

/** Browser bridge lifecycle supplied by a host adapter. */
export interface BrowserRemoteBridgeAdapter {
  readonly port: string;
  installExecutionBridge(deps: BrowserExecutionBridgeDeps): Promise<() => void>;
  installLocalBridge(deps: BrowserRemoteBridgeDeps): Promise<() => void>;
  registerDispose(dispose: () => void): void;
}

/** Host facts and optional tooling capabilities accepted by browser createApp. */
export interface AppHostAdapter extends BundlerOptions {
  /** Worker entry scripts are served by the Host's embedded resource loader. */
  readonly workerScriptDelivery?: 'embedded';
  /** Explicit Host facts and user persistence for engine startup configuration. */
  readonly configurationHost?: import('./configuration-core').EngineConfigurationHost;
  /** Host-only audio owner, constructed after configuration in every execution placement. */
  readonly createHostAudio?: (
    options?: import('@forgeax/engine-audio/webaudio').HostAudioConsumerOptions,
  ) => import('@forgeax/engine-audio/webaudio').HostAudioConsumer;
  /**
   * Attach the optional recorder to the WebGPU device a kernel created for itself. Called
   * before the kernel creates a resource on `device`; `surface` is the canvas context the
   * kernel presents to.
   */
  readonly attachGpuDeviceRecorder?: (
    device: GPUDevice,
    surface: GPUCanvasContext | undefined,
  ) => Promise<RecorderAttachment>;
  /** Optional browser-to-relay bridge supplied by a development host. */
  readonly browserRemoteBridge?: BrowserRemoteBridgeAdapter;
  /** Host-selected Node remote server autostart for this browser App. */
  readonly remoteServe?: boolean;
}

/**
 * App handle returned by createApp(...). Host owns the lifecycle and
 * interacts with the rAF loop through start / stop / pause / resume +
 * the structured error fan-out via onError.
 *
 * M1 skeleton: start / stop / pause / resume return Result.ok(undefined)
 * synchronously and onError returns a no-op unsubscribe. The 4-state
 * machine + idempotent transitions land in M2 (plan-strategy section 7).
 */
export interface App {
  /** Level instances are managed in the same realm as this World. */
  readonly levels: import('./levels/level-service').LevelService;
  /** Immutable constructor intent; domain inspection proves actual adoption. */
  readonly configuration?: import('./configuration-control').EngineConfigurationControl;
  /** Caller-owned Renderer (reference equality with the assemble input). */
  readonly renderer: Renderer;
  /** Host-owned AssetRegistry paired with this App realm, when available. */
  readonly assets?: AssetRegistry;
  /** Caller-owned World (reference equality with the assemble input). */
  readonly world: World;
  /** Host-side lifecycle and immutable diagnostics for the selected execution tier. */
  readonly execution: ExecutionControl;
  readonly observation?: AppObservation;
  /**
   * Pause frame submission and relinquish the renderer presentation surface
   * without replacing World, Renderer, AssetRegistry, plugins, or history.
   */
  releaseSurfacePreserveWorld(): Promise<Result<void, RhiError | RenderError>>;
  /** Restore the same surface and resume only when release paused a running App. */
  restoreSurface(): Promise<Result<void, RhiError | RenderError>>;
  /** Native Cordis realm that owns this App's capability fibers and effects. */
  readonly pluginContext: Context;
  /** InputBackend handle when input attach is enabled; undefined otherwise. */
  readonly input?: InputBackend;
  /** AudioBackend handle when audio attach is enabled; undefined otherwise. */
  readonly audio?: AudioBackend;
  /**
   * PhysicsWorld handle when a physics backend plugin is active; undefined
   * otherwise. Plugin activation awaits WASM initialization -- createApp
   * resolves ONLY after the WASM module is loaded, so this field is
   * populated immediately when createApp returns (AC-06: no timing gap).
   */
  readonly physics?: PhysicsWorld | undefined;
  /**
   * Immediate-mode debug-draw overlay instance (feat-20260615 debug-draw M5).
   *
   * Created automatically during createApp (canvas form). AI users call
   * `app.debugDraw.line(a, b, RED)` in any system and the overlay renders
   * at frame-end via the render-graph's debug-overlay pass. Shape calls are
   * immediate-mode — vertices accumulate per-frame and are flushed at the
   * tonemap suffix; stale data from frame N-1 is never visible in frame N.
   *
   * Undefined when debug-draw is not wired (assemble-form createApp with
   * no explicit debugDraw creation — the auto-attach is canvas-form only).
   */
  readonly debugDraw?: DebugDrawSource | undefined;
  /**
   * Begin host frame scheduling:
   *   - first call: Result.ok(undefined)
   *   - second call (already running): Result.err({ code: 'app-already-running' })
   */
  start(): Result<void, AppError>;
  /**
   * Stop host frame scheduling:
   *   - 'idle' / 'stopped' state: Result.err({ code: 'app-not-started' })
   *   - 'running' / 'paused' state: Result.ok(undefined)
   */
  stop(): Result<void, AppError>;
  /** Tear down plugins, host resources, and renderer ownership. */
  dispose(): Promise<Result<void, AppError>>;
  /**
   * Pause rAF scheduling. Idempotent in 'paused' state. M1 stub returns
   * Result.ok(undefined) unconditionally; full state machine in M2.
   */
  pause(): Result<void, AppError>;
  /**
   * Resume rAF scheduling from paused state. M1 stub returns
   * Result.ok(undefined) unconditionally; full state machine in M2.
   */
  resume(): Result<void, AppError>;
  /**
   * Advance one complete update/draw frame through the App-owned frame authority.
   * The App must be paused; deterministic tools supply the explicit delta.
   * `{ render: false }` runs only the World update (see {@link AppStepFrameOptions}).
   */
  stepFrame(deltaSeconds: number, options?: AppStepFrameOptions): Result<void, AppDispatchError>;
  /**
   * Subscribe to structured errors fan-out from the rAF loop. Returns an
   * unsubscribe handle. The callback signature deliberately excludes raw
   * Error (charter P3 -- AI users walk .code, not message strings).
   *
   * M1 stub: registers nothing and returns a no-op unsubscribe; full
   * fan-out registry lands in M4 (plan-strategy section 7).
   */
  onError(cb: (err: AppDispatchError) => void): () => void;
  /**
   * Most recent dispatched error retained for host self-inspection without
   * requiring an onError listener up front.
   */
  readonly lastError?: AppDispatchError | undefined;
  /** Optional single-frame RHI capture capability owned by the App host. */
  readonly rhiCapture?: RhiCapture;
  /**
   * Handle for the remote eval server started by createApp (dev mode).
   *
   * `undefined` in production builds and headless/dawn-node without explicit
   * opt-in. When present, the host can read `app.remote.port` for WS connection
   * details or call `await app.remote.close()` to tear down the server
   * (feat-20260629-inspector-two-layer-model M4 / w20).
   *
   * Typed as {@link RemoteHandle} from `@forgeax/engine-types` — a neutral
   * package with no dependency on `@forgeax/engine-remote`.
   */
  readonly remote?: import('@forgeax/engine-types').RemoteHandle | undefined;
}

/** Options for a paused {@link App.stepFrame}. */
export interface AppStepFrameOptions {
  /**
   * Default true. False runs the same World update (input, Time, Update and
   * FixedUpdate) but submits no picture and needs no frame receipt credit; the
   * next rendered frame draws the advanced World with a temporal reset. Queries
   * of the submitted picture (GPU picking, submitted terrain height) keep
   * answering for the last rendered frame until then.
   */
  readonly render?: boolean;
}

/** Host control returned by the unified execution path. Engine-owned objects remain realm-local. */
export type ExecutionApp = Pick<
  App,
  | 'execution'
  | 'configuration'
  | 'input'
  | 'audio'
  | 'start'
  | 'stop'
  | 'pause'
  | 'resume'
  | 'stepFrame'
  | 'onError'
  | 'lastError'
  | 'dispose'
> & {
  /** Current host surface; render-worker recovery replaces the transferred element. */
  readonly canvas?: HTMLCanvasElement;
  /** Optional eval bridge whose executor remains in the selected Engine realm. */
  readonly remoteEval?: ExecutionRemoteEval;
  /** Internal bridge-disconnect hook for revoking Worker synthetic input. */
  readonly clearInput?: () => void;
  /** Open a fresh synthetic-input lease in the Worker session. */
  readonly beginInputLease?: () => void;
  /** Finish one Worker profiler session, fenced to its World and capture id. */
  readonly finishProfiler?: (expected?: {
    readonly worldIdentity?: string;
    readonly captureId?: string;
  }) => void;
};

/** A Promise-shaped inspection call with admission and cancellation witnesses. */
export type ExecutionRemoteEval = (
  code: string,
  expectedWorldIdentity?: string,
) => Promise<unknown> & {
  readonly started: Promise<void>;
  /** Resolves with whether the Worker had already admitted the inspection. */
  readonly cancel: () => Promise<boolean>;
};

/**
 * Error union returned by the assemble-form entry. The canvas-form thin
 * wrapper widens this with EngineEnvironmentError (createRenderer
 * construction-time failure path -- plan-strategy D-5 / requirements AC-01).
 *
 * Cordis activation failures are projected into AppError at this boundary.
 */
export type AssembleAppError = AppError | RhiError | AssetRuntimeAssemblyError;

/**
 * Error union returned by the canvas-form thin wrapper. Extends
 * AssembleAppError with EngineEnvironmentError to surface
 * createRenderer construction-time failures unchanged (preserves
 * .detail.webgpuError per requirements section 6.1).
 *
 * The canvas form adds renderer construction failures.
 */
export type CanvasAppError =
  | AssembleAppError
  | EngineEnvironmentError
  | import('./configuration').EngineConfigurationError;
