import type { EntityHandle } from '@forgeax/engine-ecs';
import type {
  AmbientOcclusionSettings,
  DisplayComposition,
  FrameReceipt,
  FrameReceiptObservation,
  OutlineData,
  OutlineOcclusionValue,
  PlanarReflectionData,
  Renderer,
  RendererOptions,
  RenderProfile,
  RenderTargetWrite,
  RenderWorldLease,
} from '@forgeax/engine-render';
import type {
  KernelReadbackResult,
  KernelRenderFeature,
  KernelStandardOutputEffectsInput,
  KernelStandardPipelineFrame,
  RenderKernelExecutionTarget,
} from '@forgeax/engine-render-kernel';
import type {
  CaptureFrameOptions,
  EncodedTape,
  RecordableBackend,
  RecorderAttachment,
} from '@forgeax/engine-rhi-debug';
import * as webgpu from '@forgeax/engine-rhi-webgpu';
import type { BundlerOptions } from '@forgeax/engine-runtime/internal/renderer-host';
import CanvasTarget from 'three/src/renderers/common/CanvasTarget.js';
import type Color4 from 'three/src/renderers/common/Color4.js';
import type { RenderItem } from 'three/src/renderers/common/Renderer.js';
import type { WebGPURendererParameters as UpstreamParameters } from 'three/src/renderers/webgpu/WebGPURenderer.js';
import {
  type Camera,
  Color,
  ColorManagement,
  type ColorRepresentation,
  type CoordinateSystem,
  CubeCamera,
  CubeTexture,
  FloatType,
  HalfFloatType,
  LinearToneMapping,
  MeshBasicMaterial,
  MeshDepthMaterial,
  MeshNormalMaterial,
  NoToneMapping,
  type Object3D,
  PCFShadowMap,
  PerspectiveCamera,
  RedFormat,
  type RenderTarget,
  RGFormat,
  Scene,
  type ShadowMapType,
  SRGBColorSpace,
  type Texture,
  type ToneMapping,
  UnsignedByteType,
  Vector2,
  Vector4,
  WebGPUCoordinateSystem,
} from 'three/src/Three.Core.js';
import { captureDirectCubeEnvironment } from './direct/direct-cube-capture';
import {
  type DirectKernelInspectResult,
  ThreeDirectKernelHost,
} from './direct/direct-renderer-host';
import type { EcsRuntimeBridge } from './ecs-runtime-bridge';
import { invalid, ThreeCompatibilityError, unsupported } from './errors';
import {
  type ExternalTextureDemand,
  type ExternalTextures,
  isExternalTexture,
} from './external-textures';
import { type ThreeFullscreenProgram, ThreeFullscreenPrograms } from './fullscreen-pass';
import type { ThreeGlslMaterials } from './glsl-materials';
import type { ThreeGpuAdapterInfo } from './host/contract';
import {
  formatRhiAdapterInfo,
  type RhiAdapterInfoSnapshot,
  THREE_HOST_ADAPTER_INFO,
} from './host/internal';
import {
  resolveThreeOutputEffects,
  type ThreeOutputEffects,
  type ThreeOutputEffectsOptions,
} from './output-effects';
import { renderThreePostProcessing, type ThreePostProcessing } from './post-processing';
import type { RenderTargets } from './render-targets';
import type { RendererCallbacks } from './renderer-events';
import type { MultipassProjections } from './renderer-multipass';
import type { SceneProjection, ThreeSourceIdentity } from './scene';
import type { ThreeVolumetricFogProjection } from './volumetric-fog';
import {
  copyAndValidateThreeVolumetricFog,
  type ThreeVolumetricFogOptions,
} from './volumetric-fog-validate';

type ObservedRhi = RecorderAttachment['backend']['rhi'];
type ObservedBackendKind = 'webgpu' | 'wgpu-native' | 'wgpu-webgl2' | 'null';

function observeRhiAdapterInfo(
  baseRhi: ObservedRhi,
  onObserved: (
    backendKind: ObservedBackendKind | undefined,
    info: RhiAdapterInfoSnapshot | undefined,
  ) => void,
): ObservedRhi {
  return {
    ...baseRhi,
    requestAdapter: async (adapterOpts, compatibleSurface) => {
      const adapterRes = await baseRhi.requestAdapter(adapterOpts, compatibleSurface);
      if (!adapterRes.ok) return adapterRes;
      const realAdapter = adapterRes.value;
      onObserved(undefined, realAdapter.info);
      return {
        ok: true,
        value: {
          ...realAdapter,
          requestDevice: async (devOpts) => {
            const devRes = await realAdapter.requestDevice(devOpts);
            if (devRes.ok) {
              onObserved(devRes.value.caps.backendKind, devRes.value.adapterInfo);
            }
            return devRes;
          },
        },
      } as typeof adapterRes;
    },
  };
}

export type ThreeExecutionMode = 'direct-kernel' | 'ecs-interop';

export interface WebGPURendererParameters extends Omit<UpstreamParameters, 'canvas'> {
  readonly canvas?: HTMLCanvasElement | OffscreenCanvas;
  readonly forgeax?: {
    /** Execution path: 'ecs-interop' (default, ECS World bridge) or 'direct-kernel' (zero-ECS direct RenderKernel). */
    readonly mode?: ThreeExecutionMode;
    /** Optional pre-created RenderKernelExecutionTarget for mode='direct-kernel' (Native/WASM/WebGL2). */
    readonly kernel?: RenderKernelExecutionTarget;
    /** Optional scriptable pipeline features installed on KernelStandardSceneRenderer in mode='direct-kernel'. */
    readonly kernelFeatures?: readonly KernelRenderFeature<KernelStandardPipelineFrame>[];
    /** Optional headless target override for mode='direct-kernel'. */
    readonly headless?: boolean;
    /** Optional swapchain/output surface format for mode='direct-kernel' (e.g. 'bgra8unorm' on Metal/DX12). */
    readonly outputFormat?: GPUTextureFormat;
    /** Optional shadow map resolution for mode='direct-kernel'. */
    readonly shadowMapSize?: number;
    /** Opt-in RHI debug recorder attachment on direct-kernel (defaults to false for zero per-frame recorder overhead). */
    readonly rhiDebug?: boolean;
    /** Default: the browser WebGPU backend. An explicit backend is never silently replaced. */
    readonly backend?: RecordableBackend;
    readonly renderer?: Omit<
      RendererOptions,
      'rhi' | 'rhiInstrumentation' | 'pipeline' | 'standardProfile'
    > & {
      /** Explicit overrides of the Three compatibility profile. */
      readonly standardProfile?: Partial<RenderProfile>;
    };
    readonly bundler?: BundlerOptions;
    /** Build-produced publications. A pending load can overlap device initialization. */
    readonly materialPrograms?: readonly string[] | PromiseLike<readonly string[]>;
    readonly fullscreenPrograms?: readonly ThreeFullscreenProgram[];
  };
}

export interface ThreeFrameCapture {
  readonly tape: EncodedTape;
  readonly receipt: FrameReceipt;
  readonly sources: readonly ThreeSourceIdentity[];
  /** Native source/entity/material/pipeline identities; shared pipelines may represent several draws. */
  readonly observation: FrameReceiptObservation;
}

/** Settings for a native capture owned by a projected display camera. */
export type ThreePlanarReflectionOptions = Partial<Omit<PlanarReflectionData, 'target'>>;
/** Native selection outline authored with original Three scene objects. */
export interface ThreeOutlineOptions {
  readonly objects: readonly Object3D[];
  readonly width?: number;
  readonly visibleColor?: ColorRepresentation;
  readonly hiddenColor?: ColorRepresentation;
  readonly occlusion?: keyof typeof OutlineOcclusionValue;
}

interface ThreeOutlineSelection {
  readonly objects: readonly Object3D[];
  readonly style: Omit<Partial<OutlineData>, 'occlusion'>;
  readonly occlusion?: keyof typeof OutlineOcclusionValue;
}

const configureOutline = Symbol('configureOutline');
const configurePlanarReflection = Symbol('configurePlanarReflection');
const configureOutputEffects = Symbol('configureOutputEffects');
const configureVolumetricFog = Symbol('configureVolumetricFog');
const readFrame = Symbol('readFrame');
const readFrameReceipt = Symbol('readFrameReceipt');

export interface ThreeFrameObservation {
  readonly receipt: FrameReceipt;
  readonly observe: (
    request: Parameters<Renderer['observe']>[1],
  ) => ReturnType<Renderer['observe']>;
}

/** Snapshot the latest submission without gathering scene diagnostics or redrawing. */
export function readThreeFrame(renderer: WebGPURenderer): ThreeFrameObservation | undefined {
  return renderer[readFrame]();
}

export interface ThreeFramePacingOptions {
  /** Maximum outstanding display receipts. Defaults to two. */
  readonly maxFramesInFlight?: number;
}

/** Admit a synchronous display draw on a host tick when a frame credit is available. */
export function paceThreeDisplayFrames<Args extends unknown[]>(
  renderer: WebGPURenderer,
  draw: (...args: Args) => void,
  { maxFramesInFlight = 2 }: ThreeFramePacingOptions = {},
): (...args: Args) => boolean {
  if (!Number.isSafeInteger(maxFramesInFlight) || maxFramesInFlight < 1)
    invalid('maxFramesInFlight must be a positive safe integer').unwrap();
  let pending = 0;
  let submitting = false;
  const release = () => {
    pending -= 1;
  };
  return (...args) => {
    if (submitting || pending >= maxFramesInFlight) return false;
    const previous = renderer[readFrameReceipt]();
    let receipt: FrameReceipt | undefined;
    submitting = true;
    try {
      draw(...args);
    } finally {
      submitting = false;
      receipt = renderer[readFrameReceipt]();
      if (receipt !== undefined && receipt !== previous) {
        pending += 1;
        void (receipt.creditCompleted ?? receipt.completed).then(release, release);
      }
    }
    return receipt !== previous && receipt?.presentation === 'ready';
  };
}

/** ForgeaX integration entry; source cameras retain the upstream Three contract. */
export function setThreePlanarReflection(
  renderer: WebGPURenderer,
  camera: Camera,
  options: ThreePlanarReflectionOptions | null,
): void {
  renderer[configurePlanarReflection](camera, options);
}

/** Use the native regular outline on one projected display camera. */
export function setThreeOutline(
  renderer: WebGPURenderer,
  camera: Camera,
  options: ThreeOutlineOptions | null,
): void {
  renderer[configureOutline](camera, options);
}

/** Select native display effects for a Three camera in Standard output order. */
export function setThreeOutputEffects(
  renderer: WebGPURenderer,
  camera: Camera,
  options: ThreeOutputEffectsOptions | null,
): void {
  renderer[configureOutputEffects](camera, options);
}

/** Replace the bounded native uniform media owned by this Three scene. */
export function setThreeVolumetricFog(
  renderer: WebGPURenderer,
  scene: Scene,
  options: readonly ThreeVolumetricFogOptions[],
): void {
  renderer[configureVolumetricFog](scene, options);
}

type PreparedScene = {
  readonly entity: ReturnType<SceneProjection['sync']>;
  readonly isOverlay: boolean;
  readonly restore?: () => void;
};

const DIRECT_HINT_KEYS = new Set([
  'powerPreference',
  'forceWebGL',
  'requiredLimits',
  'trackTimestamp',
]);
const ALLOWED_RENDERER_PARAMS = new Set([
  'canvas',
  'antialias',
  'alpha',
  'depth',
  'stencil',
  'reversedDepthBuffer',
  'logarithmicDepthBuffer',
  'samples',
  'outputBufferType',
  'forgeax',
]);

function notReady(subject: string, hint: string): ThreeCompatibilityError {
  return new ThreeCompatibilityError('renderer-not-ready', subject, hint);
}

function cubeLayer(target: RenderTarget, face: number): number {
  return target.texture instanceof CubeTexture && face < 2 ? 1 - face : face;
}

function value<T>(
  result:
    | { readonly ok: true; readonly value: T }
    | { readonly ok: false; readonly error: unknown },
): T {
  if (!result.ok) throw result.error;
  return result.value;
}

async function targetWork<T>(work: Promise<T>, deadline: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              notReady(
                'RenderTarget preparation deadline',
                'Inspect the native receipt preparation blocker.',
              ),
            ),
          Math.max(0, deadline - Date.now()),
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function resolveRendererExecutionMode(
  forgeax: WebGPURendererParameters['forgeax'],
): ThreeExecutionMode {
  if (forgeax?.mode !== undefined) return forgeax.mode;
  return forgeax?.kernel !== undefined || forgeax?.kernelFeatures !== undefined
    ? 'direct-kernel'
    : 'ecs-interop';
}

function resolveRendererDomElement(
  parameters: WebGPURendererParameters,
  executionMode: ThreeExecutionMode,
): HTMLCanvasElement | OffscreenCanvas {
  if (parameters.canvas !== undefined) return parameters.canvas;
  const directHeadless =
    executionMode === 'direct-kernel' &&
    (parameters.forgeax?.kernel !== undefined || parameters.forgeax?.headless === true);
  if (directHeadless) return { width: 300, height: 150 } as unknown as OffscreenCanvas;
  if (typeof document === 'undefined') {
    unsupported('WebGPURenderer requires canvas outside a browser').unwrap();
  }
  return document.createElement('canvas');
}

function hasBeforeRender(scene: Object3D): boolean {
  return scene instanceof Scene && scene.onBeforeRender !== Scene.prototype.onBeforeRender;
}

/** A readback reads an integer rectangle inside the target's level 0. */
function validateReadbackRectangle(
  target: RenderTarget,
  x: number,
  y: number,
  width: number,
  height: number,
): void {
  if (
    ![x, y, width, height].every(Number.isSafeInteger) ||
    x < 0 ||
    y < 0 ||
    width < 1 ||
    height < 1 ||
    x + width > target.width ||
    y + height > target.height
  )
    invalid('RenderTarget readback rectangle').unwrap();
}

function mergeDirectOutputEffects(
  camFx: ThreeOutputEffects | undefined,
  postFx: KernelStandardOutputEffectsInput | undefined,
  elapsedSeconds: number,
): KernelStandardOutputEffectsInput | undefined {
  if (camFx === undefined && postFx === undefined) return undefined;
  const lens = camFx?.lens;
  const vCol = lens?.vignetteColor;
  const vignetteColor: readonly [number, number, number] | undefined =
    postFx?.vignetteColor ??
    (vCol !== undefined ? [vCol[0] ?? 0, vCol[1] ?? 0, vCol[2] ?? 0] : undefined);
  return {
    ...(camFx?.temperature !== undefined ? { temperature: camFx.temperature } : {}),
    ...(camFx?.tint !== undefined ? { tint: camFx.tint } : {}),
    ...(lens !== undefined
      ? {
          vignetteIntensity: lens.vignetteIntensity,
          vignetteRadius: lens.vignetteRadius,
          vignetteSoftness: lens.vignetteSoftness,
          grainIntensity: lens.grainIntensity,
          grainSize: lens.grainSize,
        }
      : {}),
    ...postFx,
    ...(vignetteColor === undefined ? {} : { vignetteColor }),
    elapsedSeconds: postFx?.elapsedSeconds ?? elapsedSeconds,
  };
}

/** Three's authoring objects, one Forgeax Renderer, and no upstream GPU renderer. */
export class WebGPURenderer {
  private readonly outlines = new WeakMap<Camera, ThreeOutlineSelection>();
  private readonly appliedOutlines = new WeakMap<
    Camera,
    {
      readonly selection: ThreeOutlineSelection;
      readonly entity: EntityHandle;
      readonly members: readonly EntityHandle[];
    }
  >();

  [configureOutline](camera: Camera, options: ThreeOutlineOptions | null): void {
    this.assertEcsInteropMode('setThreeOutline');
    if (options === null) {
      this.outlines.delete(camera);
      return;
    }
    const { objects, width, visibleColor, hiddenColor, occlusion } = options;
    this.outlines.set(camera, {
      objects: [...objects],
      style: {
        ...(width === undefined ? {} : { width }),
        ...(visibleColor === undefined
          ? {}
          : { visibleColor: new Float32Array(new Color(visibleColor).toArray()) }),
        ...(hiddenColor === undefined
          ? {}
          : { hiddenColor: new Float32Array(new Color(hiddenColor).toArray()) }),
      },
      ...(occlusion === undefined ? {} : { occlusion }),
    });
  }

  private planarReflections?: WeakMap<Camera, ThreePlanarReflectionOptions>;
  private outputEffects?: WeakMap<Camera, ThreeOutputEffects>;
  private directVolumetricFog?: WeakMap<Scene, readonly ThreeVolumetricFogOptions[]>;

  [configureOutputEffects](camera: Camera, options: ThreeOutputEffectsOptions | null): void {
    const next = options === null ? undefined : resolveThreeOutputEffects(options);
    if (this.executionMode === 'direct-kernel') {
      if (next === undefined) this.outputEffects?.delete(camera);
      else {
        this.outputEffects ??= new WeakMap();
        this.outputEffects.set(camera, next);
      }
      return;
    }
    const { projection, bridge } = this.ready();
    const entity = projection.entityFor(camera);
    if (entity !== undefined && projection.world.hasComponent(entity, bridge.LensEffects))
      projection.world.removeComponent(entity, bridge.LensEffects).unwrap();
    if (next === undefined) this.outputEffects?.delete(camera);
    else {
      this.outputEffects ??= new WeakMap();
      this.outputEffects.set(camera, next);
    }
  }

  private volumetricFog: ThreeVolumetricFogProjection | undefined;

  [configureVolumetricFog](scene: Scene, options: readonly ThreeVolumetricFogOptions[]): void {
    if (this.executionMode === 'direct-kernel') {
      const copied = copyAndValidateThreeVolumetricFog(options);
      if (copied.length === 0) this.directVolumetricFog?.delete(scene);
      else {
        this.directVolumetricFog ??= new WeakMap();
        this.directVolumetricFog.set(scene, copied);
      }
      return;
    }
    const { projection, bridge } = this.ready();
    this.volumetricFog ??= new bridge.ThreeVolumetricFogProjection(projection);
    this.volumetricFog.configure(scene, options);
  }

  [configurePlanarReflection](camera: Camera, options: ThreePlanarReflectionOptions | null): void {
    this.assertEcsInteropMode('setThreePlanarReflection');
    const { projection, bridge } = this.ready();
    const entity = projection.entityFor(camera);
    const world = projection.world;
    if (entity !== undefined && world.hasComponent(entity, bridge.PlanarReflection)) {
      world.removeComponent(entity, bridge.PlanarReflection).unwrap();
    }
    if (options === null) {
      this.planarReflections?.delete(camera);
      return;
    }
    this.planarReflections ??= new WeakMap();
    this.planarReflections.set(camera, {
      ...options,
      ...(options.normal === undefined ? {} : { normal: new Float32Array(options.normal) }),
    });
  }

  readonly domElement: HTMLCanvasElement | OffscreenCanvas;
  onDeviceLost: RendererCallbacks['onDeviceLost'] = (info) => {
    console.error(`THREE.WebGPURenderer: ${info.message}`, info);
  };
  onError: RendererCallbacks['onError'] = (info) => {
    console.error(`THREE.WebGPURenderer: Uncaptured ${info.api} ${info.type}: ${info.message}`);
  };
  private textureInitializationRetries: WeakMap<Texture, number> | undefined;
  private opaqueSort: ((a: RenderItem, b: RenderItem) => number) | null = null;
  private transparentSort: ((a: RenderItem, b: RenderItem) => number) | null = null;
  autoClear = true;
  autoClearColor = true;
  autoClearDepth = true;
  autoClearStencil = true;
  sortObjects = true;
  transparent = true;
  opaque = true;
  readonly shadowMap: {
    enabled: boolean;
    autoUpdate: boolean;
    needsUpdate: boolean;
    transmitted: boolean;
    type: ShadowMapType;
  } = {
    enabled: false,
    autoUpdate: true,
    needsUpdate: false,
    transmitted: false,
    type: PCFShadowMap,
  };
  readonly coordinateSystem: CoordinateSystem = WebGPUCoordinateSystem;
  readonly isWebGPURenderer = true;
  readonly isRenderer = true;
  readonly depth: boolean;
  readonly stencil: boolean;
  readonly reversedDepthBuffer: boolean;
  readonly logarithmicDepthBuffer = false;
  readonly alpha: boolean;
  private sampleCount = 0;
  private renderTarget: RenderTarget | null = null;
  private asyncTargetOperation = false;
  private cubeFacePoses?: readonly Pick<Object3D, 'position' | 'scale' | 'quaternion'>[];
  private activeCubeFace = 0;
  private activeMipmapLevel = 0;
  private pendingTargetClear:
    | {
        readonly target: RenderTarget;
        readonly face: number;
        readonly mip: number;
        color: boolean;
        depth: boolean;
        stencil: boolean;
        readonly clearColor: Color;
        clearAlpha: number;
      }
    | undefined;
  private readonly outputType: typeof HalfFloatType | typeof UnsignedByteType;
  toneMapping: ToneMapping = NoToneMapping;
  toneMappingExposure = 1;
  outputColorSpace: string = SRGBColorSpace;
  readonly executionMode: ThreeExecutionMode;
  /** Lightweight backend descriptor for r187 `three/webgpu` callers inspecting `renderer.backend`. */
  readonly backend: {
    readonly isWebGPUBackend: boolean;
    readonly isForgeaxDirectBackend: boolean;
    has(): boolean;
    get(): undefined;
    updateBinding(): void;
  };
  private recorder: RecorderAttachment | undefined;
  private readonly initializing: Promise<void>;
  private readonly fullscreenPrograms: ThreeFullscreenPrograms;
  private glslMaterials: ThreeGlslMaterials | undefined;
  private readonly profiler: RendererOptions['profiler'];
  private directHost: ThreeDirectKernelHost | undefined;
  private ecsAdapterInfo: RhiAdapterInfoSnapshot | undefined;
  private ecsBackendKind: 'webgpu' | 'wgpu-native' | 'wgpu-webgl2' | 'null' | undefined;
  private runtime:
    | {
        bridge: EcsRuntimeBridge;
        native: Renderer;
        projection: SceneProjection;
        lease: RenderWorldLease;
        multipass: MultipassProjections;
        external: ExternalTextures;
        targets: RenderTargets;
        unsubscribe: () => void;
      }
    | undefined;
  private disposed = false;
  private disposing: Promise<void> | undefined;
  private captureAbort: AbortController | undefined;
  private cancelMaterialStartup: (() => void) | undefined;
  private canvasTarget: CanvasTarget;
  private readonly canvasSize = new Vector2();
  private readonly canvasRectangle = new Vector4();
  private readonly clearColorValue = new Color(0);
  private clearAlpha = 1;
  private antialiasForBridge(bridge: EcsRuntimeBridge): number {
    return this.sampleCount === 4 ? bridge.ANTIALIAS_MSAA : bridge.ANTIALIAS_NONE;
  }
  private loop: ((time: number) => void) | null = null;
  private animationRequest: number | undefined;
  private receipt: FrameReceipt | undefined;
  private directReceipt: FrameReceipt | undefined;
  private composerAoBase: AmbientOcclusionSettings | undefined;
  readonly info = {
    autoReset: true,
    frame: 0,
    calls: 0,
    render: { frame: 0, calls: 0, frameCalls: 0, drawCalls: 0, triangles: 0, points: 0, lines: 0 },
    compute: { calls: 0, frameCalls: 0 },
    memory: { geometries: 0, textures: 0, programs: 0, renderTargets: 0, total: 0 },
    programs: [] as unknown[],
    reset(): void {
      this.calls = 0;
      this.render.calls = 0;
      this.render.frameCalls = 0;
      this.render.drawCalls = 0;
      this.render.triangles = 0;
      this.render.points = 0;
      this.render.lines = 0;
      this.compute.calls = 0;
      this.compute.frameCalls = 0;
    },
  };

  protected recordRenderCallInfo(): void {
    if (this.info.autoReset) this.info.reset();
    this.info.frame += 1;
    this.info.calls += 1;
    this.info.render.frame += 1;
    this.info.render.calls += 1;
    this.info.render.frameCalls += 1;
  }

  private validateConstructorParameters(parameters: WebGPURendererParameters): void {
    if (parameters.forgeax?.renderer && 'pipeline' in parameters.forgeax.renderer)
      invalid('forgeax.renderer.pipeline: Three compatibility owns the output pipeline').unwrap();
    for (const key of Object.keys(parameters)) {
      const isDirectHint =
        parameters.forgeax?.mode === 'direct-kernel' && DIRECT_HINT_KEYS.has(key);
      if (
        !isDirectHint &&
        !ALLOWED_RENDERER_PARAMS.has(key) &&
        parameters[key as keyof WebGPURendererParameters] !== undefined
      )
        unsupported(`WebGPURenderer parameter ${key}`).unwrap();
    }
    if (parameters.logarithmicDepthBuffer)
      unsupported('logarithmicDepthBuffer requires native logarithmic depth writers').unwrap();
  }

  constructor(parameters: WebGPURendererParameters = {}) {
    this.validateConstructorParameters(parameters);
    this.alpha = parameters.alpha ?? true;
    this.clearAlpha = this.alpha ? 0 : 1;
    this.depth = parameters.depth ?? true;
    this.stencil = parameters.stencil ?? false;
    this.reversedDepthBuffer = parameters.reversedDepthBuffer ?? false;
    this.samples = parameters.samples || (parameters.antialias ? 4 : 0);
    if (![0, 1, 4].includes(this.samples))
      unsupported('WebGPURenderer samples outside 0/1/4').unwrap();
    const output = parameters.outputBufferType ?? HalfFloatType;
    if (output !== HalfFloatType && output !== UnsignedByteType)
      unsupported('WebGPURenderer outputBufferType').unwrap();
    this.outputType = output as typeof HalfFloatType | typeof UnsignedByteType;
    this.executionMode = resolveRendererExecutionMode(parameters.forgeax);
    this.backend = {
      isWebGPUBackend: true,
      isForgeaxDirectBackend: this.executionMode === 'direct-kernel',
      has: () => false,
      get: () => undefined,
      updateBinding: () => undefined,
    };
    this.domElement = resolveRendererDomElement(parameters, this.executionMode);
    this.canvasTarget = new CanvasTarget(this.domElement);
    this.profiler = parameters.forgeax?.renderer?.profiler;
    this.fullscreenPrograms = new ThreeFullscreenPrograms(parameters.forgeax?.fullscreenPrograms);
    this.initializing = this.startInitialization(parameters, this.outputType);
    // A caller may attach its rejection handler after construction; init() retains the original error.
    void this.initializing.catch(() => undefined);
  }

  private startInitialization(
    parameters: WebGPURendererParameters,
    output: typeof HalfFloatType | typeof UnsignedByteType,
  ): Promise<void> {
    const format = output === HalfFloatType ? 'rgba16float' : 'rgba8unorm';
    return this.executionMode === 'direct-kernel'
      ? this.initializeDirectKernel(parameters.forgeax, parameters.canvas, format)
      : this.initialize(parameters.forgeax, format);
  }

  private async initializeDirectKernel(
    options: WebGPURendererParameters['forgeax'],
    explicitCanvas: HTMLCanvasElement | OffscreenCanvas | undefined,
    format: 'rgba16float' | 'rgba8unorm',
  ): Promise<void> {
    if (options?.kernel === undefined && options?.rhiDebug === true) {
      const { attachRecorder } = await import('@forgeax/engine-rhi-debug');
      this.recorder = attachRecorder(options.backend ?? webgpu).unwrap();
    }
    const directRhi =
      options?.kernel !== undefined
        ? undefined
        : (this.recorder?.backend.rhi ?? options?.backend?.rhi ?? webgpu.rhi);
    const host = new ThreeDirectKernelHost({
      kernel: options?.kernel,
      rhi: directRhi,
      recorder: this.recorder,
      canvas: explicitCanvas,
      alpha: this.alpha,
      headless: options?.headless ?? explicitCanvas === undefined,
      outputFormat: options?.outputFormat ?? (format === 'rgba16float' ? 'rgba8unorm' : format),
      shadowMapSize: options?.shadowMapSize,
      features: options?.kernelFeatures,
    });
    try {
      await host.init();
      if (this.disposed) {
        host.dispose();
        return;
      }
      this.directHost = host;
    } catch (error) {
      host.dispose();
      if (this.recorder !== undefined) {
        (await this.recorder.dispose()).unwrap();
      }
      throw error;
    }
  }

  private async initialize(
    options: WebGPURendererParameters['forgeax'],
    format: 'rgba16float' | 'rgba8unorm',
  ): Promise<void> {
    let native: Renderer | undefined;
    let projection: SceneProjection | undefined;
    const materialPrograms = Promise.race([
      Promise.resolve(options?.materialPrograms),
      new Promise<undefined>((resolve) => {
        this.cancelMaterialStartup = () => resolve(undefined);
      }),
    ]);
    // Material loading can fail while the native host still owns its startup.
    void materialPrograms.catch(() => undefined);
    try {
      const { ecsRuntimeBridge: bridge } = await import('./ecs-runtime-bridge');
      if (this.disposed) return;
      const recorder = bridge.attachRecorder(options?.backend ?? webgpu).unwrap();
      this.recorder = recorder;
      const observedRhi = observeRhiAdapterInfo(recorder.backend.rhi, (backendKind, info) => {
        if (backendKind !== undefined) this.ecsBackendKind = backendKind;
        if (info !== undefined) this.ecsAdapterInfo = info;
      });
      const host = value(
        await bridge.constructRuntimeRendererHost(
          this.domElement,
          {
            ...options?.renderer,
            // r187 configures an opaque canvas when alpha is off and premultiplied when alpha is on.
            surfaceAlphaMode: this.alpha
              ? (options?.renderer?.surfaceAlphaMode ?? 'premultiplied')
              : 'opaque',
            features: [...(options?.renderer?.features ?? []), ...this.fullscreenPrograms.features],
            standardProfile: {
              ...bridge.THREE_STANDARD_PROFILE,
              ...options?.renderer?.standardProfile,
            },
            pipeline: bridge.createThreePipeline(format),
            rhi: observedRhi,
            rhiInstrumentation: bridge.createRhiInstrumentation(recorder),
          },
          options?.bundler,
        ),
      );
      native = host.renderer;
      value(await host.initialization);
      const publications = await materialPrograms;
      if (this.disposed) {
        value(await native.dispose());
        return;
      }
      const external = new bridge.ExternalTextures(native);
      const targets = new bridge.RenderTargets(native);
      const assets = host.assets;
      this.glslMaterials = new bridge.ThreeGlslMaterials((program, template) =>
        bridge.prepareGlslMaterialTemplate(assets, program, template),
      );
      const preparedPrograms = await bridge.prepareMaterialPrograms(host.assets, publications);
      const canvasTextures = options?.backend === undefined;
      projection = new bridge.SceneProjection(host.assets, external, preparedPrograms, {
        targets,
        canvasTextures,
      });
      const lease = value(native.attach(projection.world));
      const multipass = new bridge.MultipassProjections(
        projection,
        host.assets,
        external,
        targets,
        preparedPrograms,
        this.glslMaterials,
      );
      const unsubscribe = bridge.forwardRendererEvents(native, this);
      this.runtime = {
        bridge,
        native,
        projection,
        lease,
        multipass,
        external,
        targets,
        unsubscribe,
      };
    } catch (error) {
      try {
        projection?.dispose();
        if (native !== undefined) value(await native.dispose());
      } finally {
        if (this.recorder !== undefined) (await this.recorder.dispose()).unwrap();
      }
      throw error;
    } finally {
      this.cancelMaterialStartup = undefined;
    }
  }

  async init(): Promise<this> {
    this.assertAlive();
    await this.initializing;
    if (this.executionMode === 'direct-kernel') {
      this.readyDirect();
    } else {
      this.ready();
    }
    return this;
  }

  // Read GPU adapter identity for `@forgeax/engine/three/host` via non-enumerable symbol.
  async [THREE_HOST_ADAPTER_INFO](): Promise<ThreeGpuAdapterInfo> {
    if (this.disposed) return formatRhiAdapterInfo(undefined, undefined);
    try {
      await this.initializing;
    } catch {
      return formatRhiAdapterInfo(undefined, undefined);
    }
    if (this.executionMode === 'direct-kernel') {
      return formatRhiAdapterInfo(this.directHost?.gpuBackendKind, this.directHost?.gpuAdapterInfo);
    }
    return formatRhiAdapterInfo(this.ecsBackendKind, this.ecsAdapterInfo);
  }
  get samples(): number {
    return this.sampleCount;
  }
  set samples(value: number) {
    this.assertNotCapturing();
    if (![0, 1, 4].includes(value)) unsupported('WebGPURenderer samples outside 0/1/4').unwrap();
    this.sampleCount = value;
  }
  get initialized(): boolean {
    if (this.disposed) return false;
    return this.executionMode === 'direct-kernel'
      ? (this.directHost?.isReady ?? false)
      : this.runtime !== undefined;
  }
  hasInitialized(): boolean {
    return this.initialized;
  }
  getOutputBufferType(): typeof HalfFloatType | typeof UnsignedByteType {
    return this.outputType;
  }
  getColorBufferType(): typeof HalfFloatType | typeof UnsignedByteType {
    return this.getOutputBufferType();
  }
  get currentToneMapping(): ToneMapping {
    return this.renderTarget === null ? this.toneMapping : NoToneMapping;
  }
  get currentColorSpace(): string {
    return (
      this.renderTarget?.texture.colorSpace ||
      (this.renderTarget === null ? this.outputColorSpace : 'srgb-linear')
    );
  }
  get isOutputTarget(): boolean {
    return this.renderTarget === null;
  }
  get needsFrameBufferTarget(): boolean {
    return true;
  }
  get currentSamples(): number {
    return this.renderTarget?.samples ?? this.samples;
  }
  getActiveCubeFace(): number {
    return this.activeCubeFace;
  }
  getActiveMipmapLevel(): number {
    return this.activeMipmapLevel;
  }

  getCanvasTarget(): CanvasTarget {
    return this.canvasTarget;
  }

  setCanvasTarget(target: CanvasTarget): void {
    this.assertNotCapturing();
    this.validateCanvasTarget(target);
    this.applyCanvasExtent(target);
    this.canvasTarget = target;
  }

  private fullCanvasRectangle(rectangle: Vector4): boolean {
    const size = this.canvasTarget.getSize(this.canvasSize);
    return (
      rectangle.x === 0 && rectangle.y === 0 && rectangle.z === size.x && rectangle.w === size.y
    );
  }

  /** Direct edits to the public target must pass the same admission as renderer setters. */
  private validateCanvasTarget(target: CanvasTarget): void {
    if (target.domElement !== this.domElement)
      unsupported(
        'CanvasTarget switching to another canvas requires native surface rebinding',
      ).unwrap();
    const size = target.getSize(this.canvasSize);
    const ratio = target.getPixelRatio();
    if (
      !Number.isFinite(size.x) ||
      !Number.isFinite(size.y) ||
      !Number.isFinite(ratio) ||
      size.x <= 0 ||
      size.y <= 0 ||
      ratio <= 0
    )
      invalid('CanvasTarget size/pixelRatio').unwrap();
    this.validateCanvasViewport(target, size.x, size.y);
    if (
      target.getScissorTest() &&
      !this.withinCanvas(target.getScissor(this.canvasRectangle), target)
    )
      invalid('Renderer scissor: a positive rectangle within the canvas').unwrap();
  }

  /** A positive rectangle, in Three's bottom-left canvas pixels, inside `target`'s canvas. */
  private withinCanvas(rectangle: Vector4, target = this.canvasTarget): boolean {
    const size = target.getSize(this.canvasSize);
    return (
      rectangle.toArray().every(Number.isFinite) &&
      rectangle.x >= 0 &&
      rectangle.y >= 0 &&
      rectangle.z > 0 &&
      rectangle.w > 0 &&
      rectangle.x + rectangle.z <= size.x &&
      rectangle.y + rectangle.w <= size.y
    );
  }

  private validateCanvasViewport(target: CanvasTarget, width: number, height: number): void {
    // r187's backend reads this same source-owned viewport for depth bounds.
    const viewport = (
      target as CanvasTarget & {
        _viewport: Vector4 & { minDepth?: number; maxDepth?: number };
      }
    )._viewport;
    if ((viewport.minDepth ?? 0) !== 0 || (viewport.maxDepth ?? 1) !== 1)
      unsupported('Viewport depth ranges require native per-draw depth state').unwrap();
    if (!this.withinCanvas(viewport, target) || width <= 0 || height <= 0)
      invalid('Renderer viewport: a positive rectangle within the canvas').unwrap();
  }

  private applyCanvasExtent(target: CanvasTarget): void {
    const size = target.getDrawingBufferSize(this.canvasSize);
    if (this.domElement.width !== size.x) this.domElement.width = size.x;
    if (this.domElement.height !== size.y) this.domElement.height = size.y;
  }

  setSize(width: number, height: number, updateStyle = true): void {
    this.assertNotCapturing();
    if (![width, height].every((dimension) => Number.isFinite(dimension) && dimension > 0))
      invalid('Renderer.setSize').unwrap();
    this.canvasTarget.setSize(width, height, updateStyle && 'style' in this.domElement);
  }

  getViewport(target: Vector4): Vector4 {
    return this.canvasTarget.getViewport(target);
  }
  setViewport(
    x: number | Vector4,
    y?: number,
    width?: number,
    height?: number,
    minDepth = 0,
    maxDepth = 1,
  ): void {
    this.assertNotCapturing();
    const rectangle = typeof x === 'number' ? new Vector4(x, y, width, height) : x;
    if (minDepth !== 0 || maxDepth !== 1)
      unsupported('Viewport depth ranges require native per-draw depth state').unwrap();
    this.canvasTarget.setViewport(rectangle);
  }
  getScissor(target: Vector4): Vector4 {
    return this.canvasTarget.getScissor(target);
  }
  setScissor(x: number | Vector4, y?: number, width?: number, height?: number): void {
    this.assertNotCapturing();
    const rectangle = typeof x === 'number' ? new Vector4(x, y, width, height) : x;
    if (!rectangle.toArray().every(Number.isFinite)) invalid('Renderer.setScissor').unwrap();
    this.canvasTarget.setScissor(rectangle);
  }
  getScissorTest(): boolean {
    return this.canvasTarget.getScissorTest();
  }
  setScissorTest(enabled: boolean): void {
    this.assertNotCapturing();
    this.canvasTarget.setScissorTest(enabled);
  }

  getSize(target: Vector2): Vector2 {
    return this.canvasTarget.getSize(target);
  }
  getDrawingBufferSize(target: Vector2): Vector2 {
    return this.canvasTarget.getDrawingBufferSize(target);
  }
  setDrawingBufferSize(width: number, height: number, pixelRatio: number): void {
    this.assertNotCapturing();
    if (![width, height, pixelRatio].every((value) => Number.isFinite(value) && value > 0))
      invalid('Renderer.setDrawingBufferSize').unwrap();
    this.canvasTarget.setDrawingBufferSize(width, height, pixelRatio);
  }
  getPixelRatio(): number {
    return this.canvasTarget.getPixelRatio();
  }
  setPixelRatio(ratio = 1): void {
    this.assertNotCapturing();
    if (!Number.isFinite(ratio) || ratio <= 0) invalid('Renderer.setPixelRatio').unwrap();
    this.canvasTarget.setPixelRatio(ratio);
  }
  setClearColor(color: ColorRepresentation, alpha = 1): void {
    this.assertAlive();
    this.clearColorValue.set(color);
    this.setClearAlpha(alpha);
  }
  getClearColor(target: Color4): Color4;
  getClearColor<T extends Color>(target: T): T;
  getClearColor(target: Color): Color;
  getClearColor<T extends Color>(target: T): T {
    target.copy(this.clearColorValue);
    if ('a' in target) target.a = this.clearAlpha;
    return target;
  }
  setClearAlpha(alpha: number): void {
    this.assertAlive();
    if (!Number.isFinite(alpha) || alpha < 0 || alpha > 1)
      invalid('Renderer.setClearAlpha').unwrap();
    this.clearAlpha = alpha;
  }
  getClearAlpha(): number {
    return this.clearAlpha;
  }

  getClearDepth(): number {
    return this.reversedDepthBuffer ? 0 : 1;
  }
  setClearDepth(depth: number): void {
    this.assertAlive();
    if (depth !== 1)
      unsupported('Custom depth clears require native attachment clear values').unwrap();
  }
  getClearStencil(): number {
    return 0;
  }
  setClearStencil(stencil: number): void {
    this.assertAlive();
    if (stencil !== 0)
      unsupported('Custom stencil clears require native attachment clear values').unwrap();
  }
  clearColor(): void {
    this.clear(true, false, false);
  }
  clearDepth(): void {
    this.clear(false, true, false);
  }
  clearStencil(): void {
    this.clear(false, false, true);
  }
  async clearColorAsync(): Promise<void> {
    await this.init();
    this.clearColor();
  }
  async clearDepthAsync(): Promise<void> {
    await this.init();
    this.clearDepth();
  }
  async clearStencilAsync(): Promise<void> {
    await this.init();
    this.clearStencil();
  }

  clear(color = true, depth = true, stencil = true): void {
    this.clearSelected(color, depth, stencil);
  }

  private matchesActiveTarget(target: RenderTarget | null, face: number, mip: number): boolean {
    return (
      target === this.renderTarget && face === this.activeCubeFace && mip === this.activeMipmapLevel
    );
  }

  private withTargetClearState(
    target: RenderTarget | null,
    face: number,
    mip: number,
    run: () => void,
  ): void {
    const { renderTarget, activeCubeFace, activeMipmapLevel, clearAlpha } = this;
    const clearColor = this.clearColorValue.getHex();
    try {
      this.renderTarget = target;
      this.activeCubeFace = face;
      this.activeMipmapLevel = mip;
      run();
    } finally {
      this.renderTarget = renderTarget;
      this.activeCubeFace = activeCubeFace;
      this.activeMipmapLevel = activeMipmapLevel;
      this.clearColorValue.setHex(clearColor);
      this.clearAlpha = clearAlpha;
    }
  }

  private fillUnwrittenTargets(): void {
    const pending = this.ready().targets.unwrittenSamples();
    if (pending.length === 0) return;
    this.withTargetClearState(this.renderTarget, 0, 0, () => {
      this.clearColorValue.setHex(0);
      this.clearAlpha = 0;
      for (const target of pending) {
        this.renderTarget = target;
        try {
          this.clearSelected(true, true, true, true);
        } catch (error) {
          if (!(error instanceof ThreeCompatibilityError) || error.code !== 'renderer-not-ready')
            throw error;
        }
      }
    });
  }

  private canDeferTargetClear(
    target: RenderTarget | null,
    color: boolean,
    depth: boolean,
    stencil: boolean,
  ): target is RenderTarget {
    if (target === null || !this.ready().targets.isWritten(target)) return false;
    const write = this.targetWrite(true, color, depth, stencil);
    return write !== undefined && write.viewport === undefined && write.scissor === undefined;
  }

  private deferTargetClear(
    target: RenderTarget,
    color: boolean,
    depth: boolean,
    stencil: boolean,
  ): void {
    const existing = this.pendingTargetClear;
    if (
      existing !== undefined &&
      this.matchesActiveTarget(existing.target, existing.face, existing.mip)
    ) {
      existing.color ||= color;
      existing.depth ||= depth;
      existing.stencil ||= stencil;
      if (color) {
        existing.clearColor.copy(this.clearColorValue);
        existing.clearAlpha = this.clearAlpha;
      }
      return;
    }
    this.flushPendingTargetClear();
    this.pendingTargetClear = {
      target,
      face: this.activeCubeFace,
      mip: this.activeMipmapLevel,
      color,
      depth,
      stencil,
      clearColor: this.clearColorValue.clone(),
      clearAlpha: this.clearAlpha,
    };
  }

  private flushPendingTargetClear(): void {
    const pending = this.pendingTargetClear;
    if (pending === undefined) return;
    this.pendingTargetClear = undefined;
    if (this.disposed || this.runtime === undefined) return;
    this.withTargetClearState(pending.target, pending.face, pending.mip, () => {
      this.clearColorValue.copy(pending.clearColor);
      this.clearAlpha = pending.clearAlpha;
      this.clearSelected(pending.color, pending.depth, pending.stencil, true);
    });
  }

  private takeMatchingTargetClear():
    | {
        readonly color: boolean;
        readonly depth: boolean;
        readonly stencil: boolean;
        readonly clearColor: Color;
        readonly clearAlpha: number;
      }
    | undefined {
    const pending = this.pendingTargetClear;
    if (pending === undefined) return undefined;
    if (!this.matchesActiveTarget(pending.target, pending.face, pending.mip)) {
      this.flushPendingTargetClear();
      return undefined;
    }
    const write = this.targetWrite(false, pending.color, pending.depth, pending.stencil);
    if (write === undefined || write.viewport !== undefined || write.scissor !== undefined) {
      this.flushPendingTargetClear();
      return undefined;
    }
    this.pendingTargetClear = undefined;
    return pending;
  }

  private ensureDisplayCanvas(): void {
    if (this.renderTarget !== null) return;
    this.validateCanvasTarget(this.canvasTarget);
    this.applyCanvasExtent(this.canvasTarget);
  }

  private async beginAsyncTargetOperation(): Promise<void> {
    await this.init();
    this.assertNotCapturing();
    if (this.asyncTargetOperation) invalid('Concurrent target operations').unwrap();
  }

  private clearSelected(color: boolean, depth: boolean, stencil: boolean, immediate = false): void {
    this.assertNotCapturing();
    if (this.asyncTargetOperation)
      invalid('Await the active target operation before clearing').unwrap();
    this.ensureDisplayCanvas();
    if (!color && (!this.depth || !depth) && (!this.stencil || !stencil)) return;
    if (this.executionMode === 'direct-kernel') {
      const host = this.readyDirect();
      const size = this.canvasTarget.getDrawingBufferSize(this.canvasSize);
      host.clear({
        width: size.x,
        height: size.y,
        clearColor: this.clearColorValue,
        clearAlpha: this.clearAlpha,
        color,
        depth,
        stencil,
        renderTarget: this.renderTarget,
      });
      return;
    }
    if (
      this.renderTarget === null &&
      (!color || (this.depth && !depth) || (this.stencil && !stencil))
    )
      unsupported('Partial clears require native attachment load/store control').unwrap();
    if (!immediate && this.canDeferTargetClear(this.renderTarget, color, depth, stencil)) {
      this.deferTargetClear(this.renderTarget, color, depth, stencil);
      return;
    }
    if (!immediate) this.flushPendingTargetClear();
    const { bridge, multipass } = this.ready();
    this.volumetricFog?.clear();
    const clear = multipass.prepareClear(
      this.clearColorValue,
      this.clearAlpha,
      this.toneMapping,
      this.toneMappingExposure,
      this.antialiasForBridge(bridge),
    );
    const receipt = this.submit(
      clear.entity,
      this.targetWrite(true, color, depth, stencil),
      true,
      clear.restore,
    );
    if (this.renderTarget !== null && receipt.presentation !== 'ready')
      throw notReady(
        'RenderTarget clear preparation',
        'Await clearAsync before consuming this target.',
      );
  }
  async clearAsync(color = true, depth = true, stencil = true): Promise<void> {
    const target = this.renderTarget,
      face = this.activeCubeFace,
      mip = this.activeMipmapLevel;
    await this.init();
    const assertSameTarget = () => {
      if (!this.matchesActiveTarget(target, face, mip))
        invalid('Render target changed during clearAsync; await the active operation').unwrap();
    };
    assertSameTarget();
    const deadline = Date.now() + 20000;
    for (;;) {
      assertSameTarget();
      try {
        this.clearSelected(color, depth, stencil, true);
        break;
      } catch (error) {
        if (
          !(error instanceof ThreeCompatibilityError) ||
          error.code !== 'renderer-not-ready' ||
          Date.now() >= deadline
        )
          throw error;
        const receipt = this.receipt;
        if (receipt !== undefined) {
          value(await targetWork(receipt.completed, deadline));
          if (receipt.preparationCompleted !== undefined)
            value(await targetWork(receipt.preparationCompleted, deadline));
        }
      }
    }
    if (this.renderTarget !== null && this.receipt !== undefined)
      value(await targetWork(this.receipt.completed, deadline));
  }

  render(scene: Object3D, camera: Camera): void {
    this.renderScene(scene, camera);
  }

  [renderThreePostProcessing](scene: Object3D, camera: Camera, post: ThreePostProcessing): void {
    if (this.renderTarget !== null)
      unsupported('EffectComposer requires the renderer display target').unwrap();
    this.renderScene(scene, camera, post);
  }

  private renderScene(scene: Object3D, camera: Camera, post?: ThreePostProcessing): void {
    this.assertNotCapturing();
    if (this.asyncTargetOperation)
      invalid('Await the active target operation before rendering').unwrap();
    if (this.executionMode === 'direct-kernel') {
      this.renderDirectScene(scene, camera, post);
      return;
    }
    this.fillUnwrittenTargets();
    const pendingClear = this.takeMatchingTargetClear();
    const overrideClear = pendingClear?.color === true && !(this.autoClear && this.autoClearColor);
    const prevColor = overrideClear ? this.clearColorValue.getHex() : 0;
    const prevAlpha = this.clearAlpha;
    if (overrideClear && pendingClear !== undefined) {
      this.clearColorValue.copy(pendingClear.clearColor);
      this.clearAlpha = pendingClear.clearAlpha;
    }
    let receipt: FrameReceipt;
    try {
      const prepared = this.prepare(scene, camera, undefined, post);
      const write =
        pendingClear !== undefined
          ? this.targetWrite(
              false,
              (this.autoClear && this.autoClearColor) || pendingClear.color,
              (this.autoClear && this.autoClearDepth) || pendingClear.depth,
              (this.autoClear && this.autoClearStencil) || pendingClear.stencil,
            )
          : this.targetWrite();
      receipt = this.submit(prepared.entity, write, false, prepared.restore, prepared.isOverlay);
    } finally {
      if (overrideClear) {
        this.clearColorValue.setHex(prevColor);
        this.clearAlpha = prevAlpha;
      }
    }
    if (this.renderTarget !== null && receipt.presentation !== 'ready')
      throw notReady(
        'RenderTarget preparation',
        'Await renderAsync(scene, camera) before consuming this target. No deferred scene draw is queued.',
      );
    this.recordRenderCallInfo();
    this.sceneCallback(scene, camera, 'onAfterRender');
  }

  private resolveDirectViewRectangles(
    width: number,
    height: number,
  ): {
    readonly viewport?: readonly [number, number, number, number] | undefined;
    readonly scissor?: readonly [number, number, number, number] | undefined;
  } {
    const rt = this.renderTarget;
    if (rt !== null) {
      const w = Math.max(1, Math.floor(rt.width));
      const h = Math.max(1, Math.floor(rt.height));
      const vp = rt.viewport;
      const sc = rt.scissor;
      const fullVp = vp.x === 0 && vp.y === 0 && vp.z === w && vp.w === h;
      const fullSc = sc.x === 0 && sc.y === 0 && sc.z === w && sc.w === h;
      return {
        ...(fullVp ? {} : { viewport: [vp.x, h - vp.y - vp.w, vp.z, vp.w] as const }),
        ...(rt.scissorTest && !fullSc
          ? { scissor: [sc.x, h - sc.y - sc.w, sc.z, sc.w] as const }
          : {}),
      };
    }
    const ratio = this.canvasTarget.getPixelRatio();
    const cssSize = this.canvasTarget.getSize(this.canvasSize);
    const vp = this.canvasTarget.getViewport(this.canvasRectangle);
    const fullVp = vp.x === 0 && vp.y === 0 && vp.z === cssSize.x && vp.w === cssSize.y;
    const viewport: readonly [number, number, number, number] | undefined = fullVp
      ? undefined
      : [
          Math.round(vp.x * ratio),
          Math.round((cssSize.y - vp.y - vp.w) * ratio),
          Math.max(1, Math.round(vp.z * ratio)),
          Math.max(1, Math.round(vp.w * ratio)),
        ];
    let scissor: readonly [number, number, number, number] | undefined;
    if (this.canvasTarget.getScissorTest()) {
      const sc = this.canvasTarget.getScissor(new Vector4());
      const fullSc = sc.x === 0 && sc.y === 0 && sc.z === cssSize.x && sc.w === cssSize.y;
      if (!fullSc) {
        scissor = [
          Math.max(0, Math.round(sc.x * ratio)),
          Math.max(0, Math.round((cssSize.y - sc.y - sc.w) * ratio)),
          Math.max(1, Math.min(width, Math.round(sc.z * ratio))),
          Math.max(1, Math.min(height, Math.round(sc.w * ratio))),
        ];
      }
    }
    return { viewport, scissor };
  }

  private resolveDirectClippingPlane(): readonly [number, number, number, number] | undefined {
    const planes = (
      this as unknown as {
        readonly clippingPlanes?: readonly {
          readonly normal: { readonly x: number; readonly y: number; readonly z: number };
          readonly constant: number;
        }[];
      }
    ).clippingPlanes;
    const first = planes?.[0];
    return first === undefined
      ? undefined
      : [first.normal.x, first.normal.y, first.normal.z, first.constant];
  }

  private buildDirectRenderOptions(
    host: { readonly framesSubmitted: number },
    scene: Object3D,
    camera: Camera,
    post?: ThreePostProcessing,
  ) {
    const size = this.canvasTarget.getDrawingBufferSize(this.canvasSize);
    const rects = this.resolveDirectViewRectangles(size.x, size.y);
    const camFx = this.outputEffects?.get(camera);
    return {
      width: size.x,
      height: size.y,
      clearColor: this.clearColorValue,
      clearAlpha: this.clearAlpha,
      clearColorOp: (this.autoClear && this.autoClearColor ? 'clear' : 'load') as 'clear' | 'load',
      clearDepthOp: (this.autoClear && this.autoClearDepth ? 'clear' : 'load') as 'clear' | 'load',
      viewport: rects.viewport,
      scissor: rects.scissor,
      clippingPlane: this.resolveDirectClippingPlane(),
      toneMapping: this.toneMapping,
      toneMappingExposure: this.toneMappingExposure,
      shadowMapEnabled: this.shadowMap.enabled,
      shadowMapAutoUpdate: this.shadowMap.autoUpdate || this.shadowMap.needsUpdate,
      updateMatrices: true,
      renderTarget: this.renderTarget,
      activeCubeFace: this.activeCubeFace,
      sampleCount: (this.renderTarget !== null
        ? this.renderTarget.samples > 1
          ? 4
          : 1
        : this.samples === 4
          ? 4
          : 1) as 1 | 4,
      fxaa: post?.fxaa ?? camFx?.fxaa,
      outputEffects: mergeDirectOutputEffects(
        camFx,
        post?.outputEffects,
        host.framesSubmitted * 0.016,
      ),
      volumetricFog: scene instanceof Scene ? this.directVolumetricFog?.get(scene) : undefined,
      ...(post === undefined
        ? {}
        : {
            ao: post.ao && {
              enabled: true,
              radius: post.ao.radius,
              intensity: post.ao.intensity,
              samples: post.ao.samples,
            },
            fullscreenPasses: post.fullscreen,
            bloom: post.bloom && {
              enabled: true,
              threshold: post.bloom.threshold,
              intensity: post.bloom.intensity / 3,
              radius: post.bloom.radius,
            },
          }),
    };
  }

  private renderDirectScene(scene: Object3D, camera: Camera, post?: ThreePostProcessing): void {
    const host = this.readyDirect();
    this.ensureDisplayCanvas();
    this.sceneCallback(scene, camera, 'onBeforeRender');
    host.render(scene, camera, this.buildDirectRenderOptions(host, scene, camera, post));
    if (this.shadowMap.needsUpdate) this.shadowMap.needsUpdate = false;
    this.recordRenderCallInfo();
    const frameId = host.framesSubmitted;
    const ready = !host.hasPendingShaders;
    let completedPromise:
      | Promise<
          | { readonly ok: true; readonly value: undefined }
          | { readonly ok: false; readonly error: unknown }
        >
      | undefined;
    this.directReceipt = {
      frameId,
      deviceGeneration: 1,
      presentation: ready ? 'ready' : 'pending',
      get completed() {
        completedPromise ??= host.waitForGPU().then(
          () => ({ ok: true as const, value: undefined }),
          (error: unknown) => ({ ok: false as const, error }),
        );
        return completedPromise;
      },
    } as unknown as FrameReceipt;
    this.sceneCallback(scene, camera, 'onAfterRender');
  }

  /** Renders a scene in direct-kernel mode and returns GPU readback RGBA8 pixels. */
  async renderAndReadbackDirect(scene: Object3D, camera: Camera): Promise<KernelReadbackResult> {
    await this.init();
    const host = this.readyDirect();
    this.sceneCallback(scene, camera, 'onBeforeRender');
    const opts = this.buildDirectRenderOptions(host, scene, camera);
    let res = await host.renderAndReadback(scene, camera, opts);
    for (let attempt = 0; attempt < 3 && host.hasPendingShaders; attempt++) {
      await host.waitForPendingShaders();
      res = await host.renderAndReadback(scene, camera, opts);
    }
    this.recordRenderCallInfo();
    this.sceneCallback(scene, camera, 'onAfterRender');
    return res;
  }

  /** Registers a scriptable KernelRenderFeature when running in direct-kernel mode. */
  registerKernelFeature(feature: KernelRenderFeature<KernelStandardPipelineFrame>): void {
    this.readyDirect().registerFeature(feature);
  }

  /** Unregisters a scriptable KernelRenderFeature when running in direct-kernel mode. */
  unregisterKernelFeature(name: string): boolean {
    return this.readyDirect().unregisterFeature(name);
  }

  /** Returns RenderKernel-direct inspection state when running in direct-kernel mode. */
  inspectDirectKernel(): DirectKernelInspectResult {
    return this.readyDirect().inspect();
  }

  async setAnimationLoop(
    callback: ((time: number, frame?: XRFrame) => void) | null,
  ): Promise<void> {
    this.assertAlive();
    if (this.animationRequest !== undefined) cancelAnimationFrame(this.animationRequest);
    this.animationRequest = undefined;
    this.loop = callback;
    if (callback === null) return;
    if (typeof requestAnimationFrame !== 'function')
      unsupported('setAnimationLoop requires requestAnimationFrame').unwrap();
    await this.initializing;
    if (!this.disposed && this.loop === callback && this.animationRequest === undefined)
      this.schedule();
  }
  getAnimationLoop(): ((time: number, frame?: XRFrame) => void) | null {
    return this.loop;
  }

  private schedule(): void {
    this.animationRequest = requestAnimationFrame((time) => {
      this.animationRequest = undefined;
      if (this.disposed || this.loop === null) return;
      try {
        if (this.captureAbort === undefined) this.loop(time);
      } finally {
        if (!this.disposed && this.loop !== null && this.animationRequest === undefined)
          this.schedule();
      }
    });
  }

  /** Native diagnostics are an explicit migration/debug extension. */
  subscribe(listener: Parameters<Renderer['subscribe']>[0]): () => void {
    return this.ready().native.subscribe(listener);
  }

  inspect(): {
    renderer: ReturnType<Renderer['inspect']>;
    sourceWork: ReturnType<SceneProjection['sourceWork']>;
    sources: readonly ThreeSourceIdentity[];
    receipt: FrameReceipt | undefined;
  } {
    if (this.executionMode === 'direct-kernel') {
      const info = this.readyDirect().inspect();
      return {
        renderer: {
          ...info,
          frame: info.renderer.framesSubmitted,
        } as unknown as ReturnType<Renderer['inspect']>,
        sourceWork: {
          sync: info.lastSync?.sceneRevision ?? 0,
        } as unknown as ReturnType<SceneProjection['sourceWork']>,
        sources: [],
        receipt: this.directReceipt,
      };
    }
    const { native, projection } = this.ready();
    return {
      renderer: native.inspect(),
      sourceWork: projection.sourceWork(),
      sources: projection.sources('admitted'),
      receipt: this.receipt,
    };
  }

  [readFrameReceipt](): FrameReceipt | undefined {
    if (this.disposed) return undefined;
    if (this.executionMode === 'direct-kernel') return this.directReceipt;
    return this.runtime === undefined ? undefined : this.receipt;
  }

  [readFrame](): ThreeFrameObservation | undefined {
    const receipt = this[readFrameReceipt]();
    if (receipt === undefined) return undefined;
    if (this.executionMode === 'direct-kernel') {
      return {
        receipt,
        observe: async () =>
          ({
            ok: true as const,
            value: { observations: [] },
          }) as unknown as ReturnType<ThreeFrameObservation['observe']>,
      };
    }
    const native = this.runtime?.native;
    if (native === undefined) return undefined;
    return { receipt, observe: (request) => native.observe(receipt, request) };
  }

  private async withRecorderCapture(
    options: CaptureFrameOptions,
    run: (
      recorder: RecorderAttachment | undefined,
      pending: ReturnType<RecorderAttachment['captureFrame']> | undefined,
    ) => Promise<ThreeFrameCapture>,
  ): Promise<ThreeFrameCapture> {
    const abort = new AbortController();
    this.captureAbort = abort;
    const signal =
      options.signal === undefined ? abort.signal : AbortSignal.any([abort.signal, options.signal]);
    const recorder = this.recorder;
    const pending = recorder?.captureFrame({ ...options, signal });
    try {
      if (recorder !== undefined) (await recorder.frameBoundary()).unwrap();
      this.assertAlive();
      signal.throwIfAborted();
      return await run(recorder, pending);
    } finally {
      abort.abort();
      await pending;
      if (this.captureAbort === abort) this.captureAbort = undefined;
    }
  }

  private async resolveCaptureTape(
    pending: ReturnType<RecorderAttachment['captureFrame']> | undefined,
  ): Promise<EncodedTape> {
    return pending !== undefined
      ? (await pending).unwrap()
      : ({
          tape: new Uint8Array(0),
          digest: '',
          bytes: 0,
          chunks: 0,
        } as unknown as EncodedTape);
  }

  /** Capture one already prepared scene through the existing RHI recorder. No simulation time advances. */
  async captureFrame(
    scene: Object3D,
    camera: Camera,
    options: CaptureFrameOptions = {},
  ): Promise<ThreeFrameCapture> {
    this.assertNotCapturing();
    if (this.asyncTargetOperation) invalid('Concurrent target operations').unwrap();
    if (this.executionMode === 'direct-kernel') {
      const host = this.readyDirect();
      return this.withRecorderCapture(options, async (recorder, pending) => {
        const rb = await this.renderAndReadbackDirect(scene, camera);
        if (recorder !== undefined) (await recorder.frameBoundary()).unwrap();
        const receipt =
          this.directReceipt ??
          ({
            frameId: host.inspect().renderer.framesSubmitted,
            deviceGeneration: 1,
            presentation: 'ready',
            completed: Promise.resolve({ ok: true as const, value: undefined }),
          } as unknown as FrameReceipt);
        const tape = await this.resolveCaptureTape(pending);
        const observation = {
          observations: [
            {
              domain: 'final-display',
              colorSpace: 'srgb',
              bytes: rb.pixels,
              metadata: {
                frameId: receipt.frameId,
                deviceGeneration: 1,
                format: rb.format,
                graphGeneration: 1,
                textureIdentity: 'direct-kernel-output',
                readbackIdentity: 'direct-kernel-readback',
                width: rb.width,
                height: rb.height,
                bytesPerRow: rb.width * 4,
                footprint: { resourceCount: 1, bindGroupCount: 0 },
              },
            },
          ],
        } as unknown as FrameReceiptObservation;
        return { tape, receipt, sources: [], observation };
      });
    }
    this.flushPendingTargetClear();
    const prepared = this.prepare(scene, camera);
    const { native, projection } = this.ready();
    const sources = projection.sources('admitted');
    return this.withRecorderCapture(options, async (_recorder, pending) => {
      const armed = native.requestObservation?.(['final-display']);
      if (armed === undefined) unsupported('Renderer final-display observation').unwrap();
      else value(armed);
      const receipt = this.submit(
        prepared.entity,
        this.targetWrite(),
        false,
        prepared.restore,
        prepared.isOverlay,
      );
      this.recordRenderCallInfo();
      this.sceneCallback(scene, camera, 'onAfterRender');
      value(await receipt.completed);
      if (receipt.presentation !== 'ready')
        unsupported(
          'capture requires a ready scene; render until inspect().receipt.presentation is ready',
        ).unwrap();
      const observation = value(
        await native.observe(receipt, { include: ['draws', 'bindings', 'final-display'] }),
      );
      const tape = await this.resolveCaptureTape(pending);
      return { tape, receipt, sources, observation };
    });
  }

  dispose(): Promise<void> {
    if (this.disposing !== undefined) return this.disposing;
    this.disposed = true;
    this.pendingTargetClear = undefined;
    this.loop = null;
    if (this.animationRequest !== undefined) cancelAnimationFrame(this.animationRequest);
    this.captureAbort?.abort();
    this.cancelMaterialStartup?.();
    this.disposing = (async () => {
      await this.initializing.catch(() => undefined);
      const directHost = this.directHost;
      this.directHost = undefined;
      directHost?.dispose();
      const runtime = this.runtime;
      this.runtime = undefined;
      runtime?.unsubscribe();
      runtime?.multipass.dispose();
      runtime?.lease.dispose();
      this.volumetricFog?.clear();
      this.volumetricFog = undefined;
      runtime?.projection.dispose();
      runtime?.external.dispose();
      runtime?.targets.dispose();
      try {
        if (runtime !== undefined) value(await runtime.native.dispose());
      } finally {
        try {
          if (this.recorder !== undefined) (await this.recorder.dispose()).unwrap();
        } finally {
          this.canvasTarget.dispose();
        }
      }
    })();
    return this.disposing;
  }

  getContext(): GPUCanvasContext {
    this.ready();
    const context = this.domElement.getContext('webgpu');
    if (context === null)
      return unsupported('Renderer.getContext requires a WebGPU canvas').unwrap();
    return context as GPUCanvasContext;
  }

  async renderAsync(scene: Object3D, camera: Camera): Promise<void> {
    const target = this.renderTarget,
      face = this.activeCubeFace,
      mip = this.activeMipmapLevel;
    await this.init();
    if (this.executionMode === 'direct-kernel') {
      const host = this.readyDirect();
      this.renderDirectScene(scene, camera);
      for (let attempt = 0; attempt < 3 && host.hasPendingShaders; attempt++) {
        await host.waitForPendingShaders();
        this.renderDirectScene(scene, camera);
      }
      await host.waitForGPU();
      return;
    }
    const assertTarget = () => {
      if (!this.matchesActiveTarget(target, face, mip))
        invalid('Render target changed during renderAsync; await the active operation').unwrap();
      this.assertNotCapturing();
      if (this.asyncTargetOperation) invalid('Concurrent target operations').unwrap();
    };
    assertTarget();
    this.flushPendingTargetClear();
    await this.withPreparedScene(
      scene,
      camera,
      (prepared) => {
        assertTarget();
        if (target === null) {
          this.submit(
            prepared.entity,
            this.targetWrite(),
            false,
            prepared.restore,
            prepared.isOverlay,
          );
          return;
        }
        this.asyncTargetOperation = true;
        return this.submitTargetReady(prepared).finally(() => {
          this.asyncTargetOperation = false;
        });
      },
      assertTarget,
    );
    this.recordRenderCallInfo();
    this.sceneCallback(scene, camera, 'onAfterRender');
  }

  private async withPreparedScene<T>(
    scene: Object3D,
    camera: Camera,
    consume: (prepared: PreparedScene) => T,
    assertTarget?: () => void,
  ): Promise<T> {
    const sourceMatricesReady = this.updateScene(scene, camera);
    const demand: ExternalTextureDemand = new Set();
    let prepared: PreparedScene;
    try {
      prepared = this.prepare(scene, camera, sourceMatricesReady, undefined, demand);
    } catch (error) {
      if (error !== demand) throw error;
      const { external } = this.ready();
      await Promise.all(Array.from(demand, (texture) => external.initialize(texture)));
      assertTarget?.();
      prepared = this.prepare(scene, camera, sourceMatricesReady);
    }
    return consume(prepared);
  }

  /** Full-target raw readback. Region copies and depth readback are explicit gaps. */
  async readRenderTargetPixelsAsync(
    target: RenderTarget,
    x: number,
    y: number,
    width: number,
    height: number,
    textureIndex = 0,
    activeCubeFace = 0,
  ): Promise<Uint8Array | Uint16Array | Float32Array> {
    await this.beginAsyncTargetOperation();
    if (this.executionMode === 'direct-kernel') {
      return this.readyDirect().readRenderTargetPixelsAsync(
        target,
        x,
        y,
        width,
        height,
        textureIndex,
      );
    }
    this.flushPendingTargetClear();
    validateReadbackRectangle(target, x, y, width, height);
    if (textureIndex !== 0) unsupported('RenderTarget readback MRT attachment index').unwrap();
    const { texture } = target;
    // As r187 WebGPU: the texture's own components, in its own component type.
    const channels = texture.format === RedFormat ? 1 : texture.format === RGFormat ? 2 : 4;
    const length = width * height * channels;
    const buffer =
      texture.type === FloatType
        ? new Float32Array(length)
        : texture.type === HalfFloatType
          ? new Uint16Array(length)
          : new Uint8Array(length);
    const texelBytes = channels * buffer.BYTES_PER_ELEMENT;
    const previous = this.renderTarget,
      face = this.activeCubeFace,
      mip = this.activeMipmapLevel;
    try {
      this.setRenderTarget(target, activeCubeFace, 0);
      const { native, targets, multipass } = this.ready();
      const nativeTarget = targets.target(target);
      const layer = cubeLayer(target, activeCubeFace);
      const ticket = value(native.requestTargetReadback(nativeTarget, { mipLevel: 0, layer }));
      const clear = multipass.prepareClear(
        this.clearColorValue,
        this.clearAlpha,
        LinearToneMapping,
        1,
        this.antialiasForBridge(this.ready().bridge),
      );
      const receipt = this.submit(
        clear.entity,
        this.targetWrite(true, false, false, false),
        false,
        clear.restore,
      );
      value(await receipt.completed);
      if (receipt.presentation !== 'ready')
        throw notReady(
          'RenderTarget readback preparation',
          'Complete a target renderAsync before readback.',
        );
      const observed = value(
        await native.observe(receipt, { include: ['target-readbacks'], targetReadbacks: [ticket] }),
      );
      const image = observed.targetReadbacks?.[0];
      if (image === undefined) throw new Error('missing target readback');
      // The rectangle in texture coordinates, rows from the top as WebGPU stores them.
      const rowBytes = width * texelBytes;
      const destination = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
      for (let row = 0; row < height; row++) {
        const start = (y + row) * image.bytesPerRow + x * texelBytes;
        destination.set(image.bytes.subarray(start, start + rowBytes), row * rowBytes);
      }
      return buffer;
    } finally {
      this.setRenderTarget(previous, face, mip);
    }
  }

  private async captureCubeDirect(camera: CubeCamera, scene: Scene, sigma = 0): Promise<void> {
    await captureDirectCubeEnvironment(
      this.readyDirect(),
      camera,
      scene,
      this.clearColorValue,
      this.clearAlpha,
      this.shadowMap.enabled,
      sigma,
    );
  }

  private validateCubeCaptureInput(
    camera: CubeCamera,
    options?: { readonly sigma?: number | undefined },
  ): number {
    if (camera.activeMipmapLevel !== 0)
      unsupported(
        'Cube environment capture requires mip 0; use explicit target writes for other mips',
        camera.uuid,
      ).unwrap();
    const sigma = options?.sigma ?? 0;
    if (!Number.isFinite(sigma) || sigma < 0)
      invalid('Cube environment capture sigma must be a finite non-negative number').unwrap();
    return sigma;
  }

  /** Six ordered native face writes followed by one native IBL filter. */
  async captureCubeAsync(
    camera: CubeCamera,
    scene: Scene,
    options?: { readonly sigma?: number | undefined },
  ): Promise<void> {
    const sigma = this.validateCubeCaptureInput(camera, options);
    await this.beginAsyncTargetOperation();
    if (this.executionMode === 'direct-kernel') {
      await this.captureCubeDirect(camera, scene, sigma);
      return;
    }
    this.assertEcsInteropMode('captureCubeAsync');
    this.flushPendingTargetClear();
    const target = this.renderTarget,
      face = this.activeCubeFace,
      mip = this.activeMipmapLevel;
    if (camera.parent === null) camera.updateMatrixWorld();
    if (camera.coordinateSystem !== this.coordinateSystem) {
      camera.coordinateSystem = this.coordinateSystem;
      camera.updateCoordinateSystem();
    }
    const cubeTarget = camera.renderTarget;
    const texture = cubeTarget.texture;
    const generateMipmaps = texture.generateMipmaps;
    texture.generateMipmaps = false;
    try {
      camera.updateWorldMatrix(true, false);
      const world = camera.matrixWorld.elements;
      if (
        world.some(
          (value, index) =>
            index !== 12 &&
            index !== 13 &&
            index !== 14 &&
            Math.abs(value - (index % 5 === 0 ? 1 : 0)) > 1e-6,
        )
      )
        unsupported(
          'Native cube capture accepts world translation; rotation/scale require an explicit environment transform',
          camera.uuid,
        ).unwrap();
      const source = camera.children[0];
      if (!(source instanceof PerspectiveCamera))
        invalid('CubeCamera requires its original PerspectiveCamera children').unwrap();
      const near = (source as PerspectiveCamera).near,
        far = (source as PerspectiveCamera).far;
      if (!Number.isFinite(near) || near <= 0 || !Number.isFinite(far) || far <= near)
        invalid('CubeCamera near/far').unwrap();
      if (this.cubeFacePoses === undefined) {
        const original = new CubeCamera(near, far, cubeTarget);
        original.coordinateSystem = this.coordinateSystem;
        original.updateCoordinateSystem();
        this.cubeFacePoses = original.children.map(({ position, scale, quaternion }) => ({
          position,
          scale,
          quaternion,
        }));
      }
      const facePoses = this.cubeFacePoses;
      if (
        camera.children.length !== 6 ||
        camera.children.some((child, index) => {
          const expected = facePoses[index];
          return (
            !(child instanceof PerspectiveCamera) ||
            expected === undefined ||
            child.fov !== -90 ||
            child.aspect !== 1 ||
            child.near !== near ||
            child.far !== far ||
            child.zoom !== 1 ||
            child.view !== null ||
            child.filmOffset !== 0 ||
            !child.position.equals(expected.position) ||
            !child.scale.equals(expected.scale) ||
            !child.quaternion.equals(expected.quaternion) ||
            child.layers.mask !== camera.layers.mask
          );
        })
      )
        unsupported(
          'CubeCamera requires six original, matching face lenses and transforms',
          camera.uuid,
        ).unwrap();
      const { targets, bridge } = this.ready();
      const faces = bridge.buildCubeCameraFaceViews({
        position: [world[12] ?? 0, world[13] ?? 0, world[14] ?? 0],
        near,
        far,
      });
      this.renderTarget = cubeTarget;
      this.activeMipmapLevel = 0;
      this.asyncTargetOperation = true;
      let projected: PerspectiveCamera;
      await targets.captureEnvironment(cubeTarget, {
        ...(sigma > 0 ? { blurSigma: sigma } : {}),
        prepareFace: async (layer) => {
          const view = faces[layer];
          if (view === undefined) throw new Error('Missing cube camera face');
          this.activeCubeFace = layer < 2 ? 1 - layer : layer;
          projected = new PerspectiveCamera(90, 1, near, far);
          projected.layers.mask = camera.layers.mask;
          projected.matrixAutoUpdate = false;
          projected.matrix.fromArray(view.view).invert();
          projected.matrixWorld.copy(projected.matrix);
          return this.withPreparedScene(scene, projected, (prepared) => ({
            source: this.ready().lease,
            camera: { entityKey: prepared.entity },
            geometryLane: 'direct' as const,
            clearColor: this.autoClear && this.autoClearColor,
            clearDepth: this.autoClear && this.autoClearDepth,
            clearStencil: this.autoClear && this.autoClearStencil,
          }));
        },
        onFaceSubmitted: (_layer, receipt) => {
          this.noteSubmission(receipt);
          this.sceneCallback(scene, projected, 'onAfterRender');
        },
      });
    } finally {
      this.asyncTargetOperation = false;
      texture.generateMipmaps = generateMipmaps;
      this.renderTarget = target;
      this.activeCubeFace = face;
      this.activeMipmapLevel = mip;
    }
  }

  /** Explicit GPU cube radiance -> native diffuse/PMREM, with no CPU readback. */
  async prepareEnvironment(texture: Texture): Promise<void> {
    await this.beginAsyncTargetOperation();
    if (this.executionMode === 'direct-kernel') return;
    this.assertEcsInteropMode('prepareEnvironment');
    this.flushPendingTargetClear();
    await this.ready().targets.prepareEnvironment(texture);
  }

  async initTextureAsync(texture: Texture): Promise<void> {
    await this.init();
    if (isExternalTexture(texture)) await this.ready().external.initialize(texture);
    else this.initTexture(texture);
  }

  initTexture(texture: Texture): void {
    this.assertNotCapturing();
    if (isExternalTexture(texture))
      unsupported('External textures require await initTextureAsync()', texture.uuid).unwrap();
    const { projection, native } = this.ready();
    const prepared = projection.prepareTexture(texture);
    const result = native.prepareTextureResidency(projection.world, prepared.handle);
    if (!result.ok) {
      this.textureInitializationRetries ??= new WeakMap();
      this.textureInitializationRetries.set(texture, texture.version);
      throw result.error;
    }
    const retry = this.textureInitializationRetries?.get(texture) === texture.version;
    this.textureInitializationRetries?.delete(texture);
    projection.textureInitialized(texture, prepared.uploaded || retry);
  }

  hasFeature(name: string): boolean {
    if (this.executionMode === 'direct-kernel') {
      return this.directHost?.isReady === true ? this.directHost.hasFeature(name) : false;
    }
    return value(this.ready().native.nativeDevice()).features.has(name as GPUFeatureName);
  }
  async hasFeatureAsync(name: string): Promise<boolean> {
    await this.init();
    return this.hasFeature(name);
  }

  /** Legacy declaration API: waits for physical completion of prior queue work. */
  async waitForGPU(): Promise<void> {
    if (this.executionMode === 'direct-kernel') {
      await this.readyDirect().waitForGPU();
      return;
    }
    this.flushPendingTargetClear();
    await value(this.ready().native.nativeDevice()).queue.onSubmittedWorkDone();
  }

  hasCompatibility(name: string): boolean {
    // Comparison sampling is part of this WebGPU route; unknown hints are never granted.
    value(this.ready().native.nativeDevice());
    return name === 'texture-compare';
  }

  setOpaqueSort(method: ((a: RenderItem, b: RenderItem) => number) | null): void {
    this.assertNotCapturing();
    this.opaqueSort = method;
  }

  setTransparentSort(method: ((a: RenderItem, b: RenderItem) => number) | null): void {
    this.assertNotCapturing();
    this.transparentSort = method;
  }

  resetState(): void {
    // WebGPU state belongs to individual passes. Native recording binds every pass anew.
    this.ready();
  }

  getMaxAnisotropy(): number {
    this.ready();
    return 16;
  }

  /** Default-state edges used by RendererUtils; GPU overrides remain explicit gaps. */
  getMRT(): null {
    return null;
  }
  setMRT(
    value: Parameters<import('three/src/renderers/common/Renderer.js').default['setMRT']>[0],
  ): this {
    if (value !== null) unsupported('Renderer.setMRT').unwrap();
    return this;
  }
  getRenderObjectFunction(): null {
    return null;
  }
  setRenderObjectFunction(
    value: Parameters<
      import('three/src/renderers/common/Renderer.js').default['setRenderObjectFunction']
    >[0],
  ): void {
    if (value !== null) unsupported('Renderer.setRenderObjectFunction').unwrap();
  }
  setRenderTarget(
    target: import('three/src/Three.Core.js').RenderTarget | null,
    activeCubeFace = 0,
    activeMipmapLevel = 0,
  ): void {
    this.assertNotCapturing();
    if (this.asyncTargetOperation)
      invalid('Await the active target operation before switching targets').unwrap();
    if (target !== null && this.executionMode !== 'direct-kernel')
      this.ready().targets.select(target);
    if (
      !Number.isInteger(activeCubeFace) ||
      activeCubeFace < 0 ||
      activeCubeFace > 5 ||
      !Number.isSafeInteger(activeMipmapLevel) ||
      activeMipmapLevel < 0
    )
      invalid('Renderer.setRenderTarget face/mip selectors').unwrap();
    if (
      this.pendingTargetClear !== undefined &&
      (this.pendingTargetClear.target !== target ||
        this.pendingTargetClear.face !== activeCubeFace ||
        this.pendingTargetClear.mip !== activeMipmapLevel)
    ) {
      this.flushPendingTargetClear();
    }
    // r187 retains these selectors even on the default framebuffer; they do not select a GPU subresource there.
    this.renderTarget = target;
    this.activeCubeFace = activeCubeFace;
    this.activeMipmapLevel = activeMipmapLevel;
  }
  getRenderTarget(): RenderTarget | null {
    return this.renderTarget;
  }

  private sceneCallback(
    scene: Object3D,
    camera: Camera,
    event: 'onBeforeRender' | 'onAfterRender',
  ): void {
    if (scene instanceof Scene)
      Reflect.apply(scene[event], scene, [this, scene, camera, this.renderTarget]);
  }

  private updateScene(scene: Object3D, camera: Camera): boolean {
    if (
      camera.coordinateSystem !== this.coordinateSystem ||
      camera.reversedDepth !== this.reversedDepthBuffer
    ) {
      Object.assign(camera, { _reversedDepth: this.reversedDepthBuffer });
      camera.coordinateSystem = this.coordinateSystem;
      if ('updateProjectionMatrix' in camera && typeof camera.updateProjectionMatrix === 'function')
        camera.updateProjectionMatrix();
    }
    const sourceMatricesReady = hasBeforeRender(scene);
    if (sourceMatricesReady) this.ready().projection.updateMatrices(scene, camera);
    this.sceneCallback(scene, camera, 'onBeforeRender');
    return sourceMatricesReady;
  }

  private validatePrepareState(native: ReturnType<WebGPURenderer['ready']>['native']): void {
    if (this.shadowMap.transmitted)
      unsupported('Transmitted-color shadow maps require native colored shadow transport').unwrap();
    if (
      this.renderTarget === null &&
      (!this.autoClear ||
        !this.autoClearColor ||
        (this.depth && !this.autoClearDepth) ||
        (this.stencil && !this.autoClearStencil))
    )
      unsupported('Renderer partial/no-clear rendering').unwrap();
    if (this.outputColorSpace !== SRGBColorSpace && this.outputColorSpace !== 'display-p3')
      unsupported('Renderer.outputColorSpace outside sRGB/Display P3').unwrap();
    this.ensureDisplayCanvas();
    value(
      native.setOutputColorSpace(this.outputColorSpace === 'display-p3' ? 'display-p3' : 'srgb'),
    );
  }

  private buildCameraSettings(
    bridge: EcsRuntimeBridge,
    effects: ThreeOutputEffects | undefined,
    post?: ThreePostProcessing,
  ) {
    const antialias = this.antialiasForBridge(bridge);
    return {
      toneMapping: this.toneMapping === NoToneMapping ? LinearToneMapping : this.toneMapping,
      exposure: this.toneMapping === NoToneMapping ? 1 : this.toneMappingExposure,
      antialias: effects?.fxaa
        ? antialias === bridge.ANTIALIAS_MSAA
          ? bridge.ANTIALIAS_MSAA_FXAA
          : bridge.ANTIALIAS_FXAA
        : antialias,
      temperature: effects?.temperature,
      tint: effects?.tint,
      bloom: post?.bloom,
      clearColor: this.clearColorValue,
      clearAlpha: this.clearAlpha,
    };
  }

  private syncOutputEffects(
    bridge: EcsRuntimeBridge,
    projection: SceneProjection,
    entity: EntityHandle,
    effects: ThreeOutputEffects | undefined,
  ): void {
    if (this.outputEffects === undefined) return;
    const lens = effects?.lens;
    const hasLens = projection.world.hasComponent(entity, bridge.LensEffects);
    if (lens !== undefined && !hasLens)
      projection.world.addComponent(entity, { component: bridge.LensEffects, data: lens }).unwrap();
    else if (lens === undefined && hasLens)
      projection.world.removeComponent(entity, bridge.LensEffects).unwrap();
  }

  private prepare(
    scene: Object3D,
    camera: Camera,
    sourceMatricesReady?: boolean,
    post?: ThreePostProcessing,
    externalDemand?: ExternalTextureDemand,
  ): PreparedScene {
    const { bridge, multipass, native, projection } = this.ready();
    this.validatePrepareState(native);
    const sourceReady = sourceMatricesReady ?? this.updateScene(scene, camera);
    const effects = this.renderTarget === null ? this.outputEffects?.get(camera) : undefined;
    const cameraSettings = this.buildCameraSettings(bridge, effects, post);
    const renderHeight = this.renderTarget?.height ?? this.domElement.height;
    const offscreen = this.renderTarget !== null;
    const overlay = multipass.tryPrepareOverlay(
      scene,
      camera,
      cameraSettings,
      renderHeight,
      offscreen,
    );
    if (overlay !== undefined) {
      this.projectCameraEffects(bridge, projection, overlay.entity, camera, post);
      this.projectComposerProfile(native, post);
      this.fullscreenPrograms.select(post?.fullscreen, this.domElement.height);
      return { entity: overlay.entity, isOverlay: true, restore: overlay.restore };
    }
    multipass.beforePrimaryDraw(scene, offscreen);
    const entity = projection.syncCamera(scene, camera, cameraSettings, {
      externalDemand,
      deferResourceSweep: offscreen,
      pixelRatio: this.getPixelRatio(),
      glsl: this.glslMaterials,
      renderHeight,
      depth: this.renderTarget?.depthBuffer ?? this.depth,
      stencil: this.renderTarget?.stencilBuffer ?? this.stencil,
      sortObjects: this.sortObjects,
      nativeTransparentOrder: this.sortObjects && this.transparentSort === null,
      transparentSort: this.transparentSort,
      opaqueOrder: true,
      opaqueSort: this.opaqueSort,
      opaque: this.opaque,
      transparent: this.transparent,
      updateMatrices: !sourceReady,
      ecsPoses: !sourceReady,
      shadowMap: { ...this.shadowMap, cameraLayers: camera.layers.mask },
    });
    this.projectCameraEffects(bridge, projection, entity, camera, post);
    this.projectOutline(bridge, projection, entity, camera);
    this.syncOutputEffects(bridge, projection, entity, effects);
    this.volumetricFog?.sync(
      this.renderTarget === null && scene instanceof Scene ? scene : undefined,
    );
    this.projectComposerProfile(native, post);
    this.fullscreenPrograms.select(post?.fullscreen, this.domElement.height);
    const unlitOverride =
      scene instanceof Scene &&
      (scene.overrideMaterial instanceof MeshNormalMaterial ||
        scene.overrideMaterial instanceof MeshDepthMaterial ||
        scene.overrideMaterial instanceof MeshBasicMaterial);
    return {
      entity,
      isOverlay: false,
      ...(unlitOverride ? { restore: multipass.suppressShadows() } : {}),
    };
  }

  private projectOutline(
    bridge: EcsRuntimeBridge,
    projection: SceneProjection,
    entity: EntityHandle,
    camera: Camera,
  ): void {
    const world = projection.world;
    const selection = this.renderTarget === null ? this.outlines.get(camera) : undefined;
    const previous = this.appliedOutlines.get(camera);
    if (selection === undefined && previous === undefined) return;
    const handles = new Set<EntityHandle>();
    for (const root of selection?.objects ?? []) {
      root.traverseVisible((object) => {
        const handle = projection.entityFor(object);
        if (handle !== undefined && world.hasComponent(handle, bridge.MeshRenderer))
          handles.add(handle);
      });
    }
    const hasOutline = world.hasComponent(entity, bridge.Outline);
    if (selection === undefined || handles.size === 0) {
      if (hasOutline) world.removeComponent(entity, bridge.Outline).unwrap();
      this.appliedOutlines.delete(camera);
      return;
    }
    if (
      hasOutline &&
      previous?.entity === entity &&
      previous.selection === selection &&
      previous.members.length === handles.size &&
      previous.members.every((member) => handles.has(member))
    )
      return;
    const members = [...handles];
    const data = {
      ...selection.style,
      ...(selection.occlusion === undefined
        ? {}
        : { occlusion: bridge.OutlineOcclusionValue[selection.occlusion] }),
      entities: members,
    };
    if (hasOutline && previous?.selection === selection) {
      world.set(entity, bridge.Outline, { entities: members }).unwrap();
    } else {
      if (hasOutline) world.removeComponent(entity, bridge.Outline).unwrap();
      world.addComponent(entity, { component: bridge.Outline, data }).unwrap();
    }
    this.appliedOutlines.set(camera, { selection, entity, members });
  }

  private projectComposerProfile(
    native: ReturnType<WebGPURenderer['ready']>['native'],
    post: ThreePostProcessing | undefined,
  ): void {
    const composerUsesGtao = post?.ao !== undefined;
    if (composerUsesGtao !== (this.composerAoBase !== undefined)) {
      const { profile } = native.inspect({ fields: ['profile'] });
      const ambientOcclusion = this.composerAoBase ?? {
        ...profile.ambientOcclusion,
        method: 'gtao' as const,
        gtao: {
          ...(post?.ao?.radius === undefined ? {} : { falloffEnd: post.ao.radius }),
          ...(post?.ao?.downsample === undefined ? {} : { downsample: post.ao.downsample }),
        },
      };
      value(native.setProfile({ ...profile, ambientOcclusion }));
      this.composerAoBase = composerUsesGtao ? profile.ambientOcclusion : undefined;
    }
  }

  private projectCameraEffects(
    bridge: EcsRuntimeBridge,
    projection: SceneProjection,
    entity: ReturnType<SceneProjection['sync']>,
    camera: Camera,
    post: ThreePostProcessing | undefined,
  ): void {
    const hasAO = projection.world.hasComponent(entity, bridge.AmbientOcclusion);
    if (post?.ao !== undefined) {
      const { samples, downsample: _downsample, ...settings } = post.ao;
      const quality =
        samples === undefined || samples > 16
          ? bridge.AMBIENT_OCCLUSION_QUALITY_HIGH
          : samples > 8
            ? bridge.AMBIENT_OCCLUSION_QUALITY_MEDIUM
            : bridge.AMBIENT_OCCLUSION_QUALITY_LOW;
      const data = { ...settings, quality };
      if (hasAO) projection.world.set(entity, bridge.AmbientOcclusion, data).unwrap();
      else
        projection.world
          .addComponent(entity, { component: bridge.AmbientOcclusion, data })
          .unwrap();
    } else if (hasAO) {
      projection.world.removeComponent(entity, bridge.AmbientOcclusion).unwrap();
    }
    const reflection = this.renderTarget === null ? this.planarReflections?.get(camera) : undefined;
    if (
      reflection !== undefined &&
      !projection.world.hasComponent(entity, bridge.PlanarReflection)
    ) {
      projection.world
        .addComponent(entity, { component: bridge.PlanarReflection, data: reflection })
        .unwrap();
    }
  }

  private targetRectangles(
    target: RenderTarget,
    clears: boolean,
  ): Pick<RenderTargetWrite, 'viewport' | 'scissor'> {
    const level = this.activeMipmapLevel;
    const width = Math.max(1, target.width >> level);
    const height = Math.max(1, target.height >> level);
    type Rectangle = Pick<Vector4, 'x' | 'y' | 'z' | 'w'>;
    const atLevel = (rectangle: Vector4): Rectangle =>
      level === 0
        ? rectangle
        : {
            x: rectangle.x,
            y: rectangle.y,
            z: Math.floor(rectangle.z) >> level,
            w: Math.floor(rectangle.w) >> level,
          };
    const whole = (rectangle: Rectangle) =>
      rectangle.x === 0 && rectangle.y === 0 && rectangle.z === width && rectangle.w === height;
    const pixels = (rectangle: Rectangle, name: string) => {
      const values = [rectangle.x, height - rectangle.y - rectangle.w, rectangle.z, rectangle.w];
      if (
        !values.every((value) => Number.isSafeInteger(value) && value >= 0) ||
        rectangle.z <= 0 ||
        rectangle.w <= 0 ||
        rectangle.x + rectangle.z > width ||
        rectangle.y + rectangle.w > height
      )
        invalid(
          `RenderTarget.${name}: an integer rectangle within the written level`,
          target.texture.uuid,
        ).unwrap();
      return values as [number, number, number, number];
    };
    const viewport = atLevel(target.viewport);
    const scissor = atLevel(target.scissor);
    const scissored = target.scissorTest && !whole(scissor);
    if (scissored && clears)
      unsupported(
        'RenderTarget clear inside a scissor box: native clears fill the whole level',
        target.texture.uuid,
      ).unwrap();
    return {
      ...(whole(viewport) ? {} : { viewport: pixels(viewport, 'viewport') }),
      ...(scissored ? { scissor: pixels(scissor, 'scissor') } : {}),
    };
  }

  private targetWrite(
    clearOnly = false,
    color = this.autoClear && this.autoClearColor,
    depth = this.autoClear && this.autoClearDepth,
    stencil = this.autoClear && this.autoClearStencil,
  ): RenderTargetWrite | undefined {
    const target = this.renderTarget;
    if (target === null) return undefined;
    const cube = target.texture instanceof CubeTexture;
    if (
      (!cube && this.activeCubeFace !== 0) ||
      this.activeMipmapLevel > Math.floor(Math.log2(Math.max(target.width, target.height)))
    )
      invalid('Renderer target face/mip extent').unwrap();
    return {
      target: this.ready().targets.target(target),
      layer: cubeLayer(target, this.activeCubeFace),
      mipLevel: this.activeMipmapLevel,
      clearColor: color,
      clearDepth: depth,
      clearStencil: stencil,
      clearOnly,
      ...this.targetRectangles(target, color || depth || stencil),
      ...(!cube && !clearOnly && this.activeMipmapLevel === 0 && target.texture.generateMipmaps
        ? { generateMipmaps: true }
        : {}),
    };
  }

  private async submitTargetReady(prepared: PreparedScene): Promise<void> {
    const deadline = Date.now() + 20000;
    const write = this.targetWrite();
    try {
      for (;;) {
        const receipt = this.submit(prepared.entity, write, false, undefined, prepared.isOverlay);
        const completed = await targetWork(receipt.completed, deadline);
        value(completed);
        if (receipt.presentation === 'ready') return;
        if (Date.now() >= deadline)
          throw notReady(
            'RenderTarget preparation deadline',
            'Inspect the native receipt preparation blocker.',
          );
        if (receipt.preparationCompleted !== undefined)
          value(await targetWork(receipt.preparationCompleted, deadline));
        else await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
    } finally {
      prepared.restore?.();
    }
  }

  private submit(
    entity: ReturnType<SceneProjection['sync']>,
    targetWrite = this.targetWrite(),
    clearOnly = false,
    restore?: () => void,
    isOverlay = false,
  ): FrameReceipt {
    const { native, lease, projection, multipass } = this.ready();
    try {
      const displayComposition =
        targetWrite === undefined
          ? this.displayView(entity, clearOnly, projection.world)
          : undefined;
      const profileFrame = this.profiler?.activeSession()?.currentFrameToken();
      const receipt = value(
        native.draw({
          source: lease,
          camera: { entityKey: entity },
          geometryLane: 'direct',
          ...(profileFrame === undefined ? {} : { profileFrame }),
          ...(targetWrite === undefined ? {} : { targetWrite }),
          ...(displayComposition === undefined ? {} : { displayComposition }),
        }),
      );
      this.noteSubmission(receipt);
      if (targetWrite === undefined) multipass.afterDisplayDraw(isOverlay);
      return receipt;
    } finally {
      restore?.();
    }
  }

  private displayView(
    entity: ReturnType<SceneProjection['sync']>,
    clearOnly: boolean,
    world = this.ready().projection.world,
  ): DisplayComposition | undefined {
    const size = this.canvasTarget.getSize(this.canvasSize);
    const ratio = this.canvasTarget.getPixelRatio();
    const scissorTest = this.canvasTarget.getScissorTest();
    const scissor = this.canvasTarget.getScissor(new Vector4());
    const viewport = clearOnly
      ? scissorTest
        ? scissor
        : new Vector4(0, 0, size.x, size.y)
      : this.canvasTarget.getViewport(new Vector4());
    const partial =
      !this.fullCanvasRectangle(viewport) || (scissorTest && !this.fullCanvasRectangle(scissor));
    const { bridge } = this.ready();
    if (!partial) {
      if (world.hasComponent(entity, bridge.CameraView))
        world.removeComponent(entity, bridge.CameraView).unwrap();
      return undefined;
    }
    const data = {
      viewport: new Float32Array([
        viewport.x / size.x,
        1 - (viewport.y + viewport.w) / size.y,
        viewport.z / size.x,
        viewport.w / size.y,
      ]),
    };
    if (world.hasComponent(entity, bridge.CameraView))
      world.set(entity, bridge.CameraView, data).unwrap();
    else world.addComponent(entity, { component: bridge.CameraView, data }).unwrap();
    if (!scissorTest) {
      const clear = ColorManagement.workingToColorSpace(
        this.clearColorValue.clone(),
        this.outputColorSpace,
      );
      return { clearColor: [clear.r, clear.g, clear.b, this.clearAlpha] };
    }
    // WebGL clears the scissor box and the view fills its viewport: the box lies inside it.
    if (
      scissor.x < viewport.x ||
      scissor.y < viewport.y ||
      scissor.x + scissor.z > viewport.x + viewport.z ||
      scissor.y + scissor.w > viewport.y + viewport.w
    )
      unsupported('Renderer scissor box outside the viewport it clears').unwrap();
    return {
      scissor: [
        Math.round(scissor.x * ratio),
        Math.round((size.y - scissor.y - scissor.w) * ratio),
        Math.max(1, Math.round(scissor.z * ratio)),
        Math.max(1, Math.round(scissor.w * ratio)),
      ],
    };
  }

  private noteSubmission(receipt: FrameReceipt): void {
    this.receipt = receipt;
    if (receipt.presentation === 'ready') {
      this.ready().projection.submitted();
      if (this.renderTarget !== null && this.activeMipmapLevel === 0)
        this.ready().targets.submitted(this.renderTarget);
    }
  }

  protected directRenderCounts():
    | { readonly calls: number; readonly triangles: number }
    | undefined {
    if (
      this.executionMode !== 'direct-kernel' ||
      this.directHost === undefined ||
      !this.directHost.isReady
    )
      return undefined;
    return this.directHost.lastFrameCounts();
  }

  private assertAlive(): void {
    if (this.disposed)
      throw new ThreeCompatibilityError(
        'renderer-disposed',
        'WebGPURenderer',
        'Create a new renderer.',
      );
  }
  private assertNotCapturing(): void {
    this.assertAlive();
    if (this.captureAbort !== undefined)
      throw new ThreeCompatibilityError(
        'renderer-capture-busy',
        'WebGPURenderer',
        'Await the current capture before rendering or capturing again.',
      );
  }
  private assertEcsInteropMode(subject: string): void {
    if (this.executionMode === 'direct-kernel') {
      throw new ThreeCompatibilityError(
        'three-direct-kernel-unsupported',
        subject,
        'This API requires ECS interop. Use forgeax.mode = "ecs-interop" for hybrid Engine+Three scenes.',
      );
    }
  }
  private readyDirect(): ThreeDirectKernelHost {
    this.assertAlive();
    if (this.executionMode !== 'direct-kernel') {
      throw new ThreeCompatibilityError(
        'three-direct-kernel-unsupported',
        'Direct RenderKernel API',
        'Enable forgeax.mode = "direct-kernel" to access direct RenderKernel controls.',
      );
    }
    if (this.directHost === undefined || !this.directHost.isReady) {
      throw notReady('WebGPURenderer(direct-kernel)', 'Await renderer.init() before rendering.');
    }
    return this.directHost;
  }
  private ready() {
    this.assertAlive();
    this.assertEcsInteropMode('ECS-bridged WebGPURenderer runtime');
    if (this.runtime === undefined)
      throw notReady('WebGPURenderer', 'Await renderer.init() or use setAnimationLoop().');
    return this.runtime;
  }
}
