import type { FrameReceipt, FrameReceiptObservation } from '@forgeax/engine-render';
import * as RK from '@forgeax/engine-render-kernel';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import type {
  CaptureFrameOptions,
  EncodedTape,
  RecorderAttachment,
} from '@forgeax/engine-rhi-debug';
import type CanvasTarget from 'three/src/renderers/common/CanvasTarget.js';
import * as THREE from 'three/src/Three.Core.js';
import * as AB from '../assets/thin-asset-bridge.js';
import { invalid, ThreeCompatibilityError, unsupported } from '../errors.js';
export interface RhiAdapterInfoSnapshot {
  readonly vendor: string;
  readonly architecture: string;
  readonly device: string;
  readonly description: string;
  readonly isFallbackAdapter: boolean;
}

import { resolveContextNodeOutput } from '../output-effects.js';
import type { ThreePostProcessing } from '../post-processing.js';
import type { WebGPURenderer, WebGPURendererParameters } from '../renderer.js';
import { type StaticAuditMode, setStaticAuditMode } from '../scene/static-contract.js';
import * as SS from '../scene/thin-scene-sync.js';
import { ForgeaxWGSLNodeBuilder } from '../tsl/forgeax-wgsl-node-builder.js';
import { PostFeatureAdapter, type TslPostGraphPlan } from '../tsl/post-feature-adapter.js';

type KA = RK.KernelAssetApi;
type SR = RK.KernelStandardSceneRenderer;
type KT = RK.RenderKernelExecutionTarget;
type KFeat = RK.KernelRenderFeature<RK.KernelStandardPipelineFrame>;
type RT = THREE.RenderTarget;
type Tex = THREE.Texture;
type Obj = THREE.Object3D;
type Cam = THREE.Camera;
type Rect = RK.PixelRectTuple;

const AUX_LAYER = 0x4000_0000;
const unw = RK.unwrapKernelResult;
const notReady = (s: string, h: string) => new ThreeCompatibilityError('renderer-not-ready', s, h);

type SyncCam = Cam &
  Partial<{
    isPerspectiveCamera: boolean;
    isOrthographicCamera: boolean;
    isArrayCamera: boolean;
    near: number;
    far: number;
    cameras: readonly Cam[];
    updateProjectionMatrix: () => void;
  }>;

export function syncCamCoord(c: SyncCam, coord: THREE.CoordinateSystem): void {
  if (c.coordinateSystem !== coord) {
    c.coordinateSystem = coord;
    c.updateProjectionMatrix?.();
  } else if (
    coord === THREE.WebGPUCoordinateSystem &&
    typeof c.near === 'number' &&
    typeof c.far === 'number' &&
    Number.isFinite(c.near + c.far) &&
    c.far > c.near &&
    RK.isOpenGlProjectionMatrix(
      Boolean(c.isPerspectiveCamera),
      Boolean(c.isOrthographicCamera),
      c.projectionMatrix.elements,
      c.near,
      c.far,
    )
  ) {
    const m = c.projectionMatrix.elements;
    for (const k of [2, 6, 10, 14] as const) m[k] = 0.5 * ((m[k] ?? 0) + (m[k + 1] ?? 0));
    c.projectionMatrixInverse.copy(c.projectionMatrix).invert();
  }
  if (c.isArrayCamera && c.cameras) {
    for (const sub of c.cameras) syncCamCoord(sub as SyncCam, coord);
  }
}

export const mkObs = (frameId: number, rb: RK.KernelReadbackResult) =>
  RK.createKernelDisplayObservation(frameId, rb) as unknown as FrameReceiptObservation;

export type DirectCanvasTarget = {
  readonly kernel: KT;
  present?(f: { readonly id: RK.TextureId; readonly width: number; readonly height: number }): void;
  dispose?(): void;
};
export type ThinRendererFacadeOptions = {
  readonly pipelineKind?: RK.RenderPathKind | undefined;
  readonly assetBackend: AB.ThinAssetBackend;
  readonly transformFlushTarget: RK.SlabTransformFlushTarget;
  readonly fusedNativeUiBg?: boolean | undefined;
};
export interface ThinRenderFrameReport {
  readonly frameIndex: number;
  readonly syncStats: SS.ThinSceneSyncStats;
  readonly activeFeatures: number;
}
export type DirectKernelInspectResult = {
  readonly mode: 'direct-kernel';
  readonly state: 'ready' | 'device-lost' | 'disposed';
  readonly supportsScene4Bgl: boolean;
  readonly renderer: ReturnType<SR['stats']>;
  readonly graph: ReturnType<SR['inspectGraph']>;
  readonly lastSync?: SS.ThreeRuntimeSyncOutput['stats'] | undefined;
  readonly compatibility: {
    readonly droppedBuckets: number;
    readonly degradedBuckets: number;
    readonly approximatedBuckets: number;
    readonly exactBuckets: number;
    readonly totalBuckets: number;
    readonly entries: readonly never[];
  };
};

const ZERO_COMPAT: DirectKernelInspectResult['compatibility'] = {
  droppedBuckets: 0,
  degradedBuckets: 0,
  approximatedBuckets: 0,
  exactBuckets: 0,
  totalBuckets: 0,
  entries: [],
};

type RenderReq = {
  width?: number;
  height?: number;
  rt?: RT | null;
  clearColor?: THREE.Color;
  clearAlpha?: number;
  toneMapping?: THREE.ToneMapping;
  exposure?: number;
  shadowOn?: boolean;
  updateMatrices?: boolean;
  post?: ThreePostProcessing;
  ticket?: number;
};

export class ThinRendererFacade {
  readonly directKernel = true;
  readonly slabs = new RK.SceneSlabSet();
  readonly tsl = new ForgeaxWGSLNodeBuilder();
  assets!: AB.ThinThreeAssetBridge;
  sceneSync!: SS.ThinThreeSceneSync;
  pipeline: ReturnType<typeof RK.createMobile1PassForwardPipeline>;
  private readonly flushTarget?: RK.SlabTransformFlushTarget | undefined;
  private readonly host?: WebGPURenderer | undefined;
  private readonly params?: WebGPURendererParameters | undefined;
  private readonly targetPool = new RK.KernelExternalTargetPool<RT, Tex, THREE.DepthTexture>();
  private readonly extFeatures = new Map<string, KFeat>();
  private readonly isoTargets = new Map<string, RT>();
  private readonly vpScr = new Float32Array(16);
  private readonly vec2Scr = new THREE.Vector2();
  private readonly vec4ScrA = new THREE.Vector4();
  private readonly vec4ScrB = new THREE.Vector4();
  disp = false;
  isWgpu = true;
  api?: string | undefined;
  rec?: RecorderAttachment | undefined;
  rcp?: FrameReceipt | undefined;
  initP: Promise<void> = Promise.resolve();
  capAb?: AbortController | undefined;
  nativeBackendName?: string | undefined;
  gpuAdapterInfo?: RhiAdapterInfoSnapshot | undefined;
  gpuBackendKind?: 'webgpu' | 'wgpu-native' | 'wgpu-webgl2' | 'null' | undefined;
  private readonly st = {
    w: 1280,
    h: 720,
    fi: 0,
    ticket: 1,
    postOn: false,
    vfOn: false,
    headless: true,
    lost: false,
    hdrFmt: 'rgba16float' as GPUTextureFormat,
    outFmt: 'rgba8unorm' as GPUTextureFormat,
    counts: { calls: 0, triangles: 0 } as { readonly calls: number; readonly triangles: number },
    queuedFrameId: undefined as number | undefined,
    asyncCachedFid: -1,
    asyncCounts: { calls: 0, triangles: 0 } as {
      readonly calls: number;
      readonly triangles: number;
    },
    feats: new Set<string>() as ReadonlySet<string>,
    maxLayers: undefined as number | undefined,
    kernel: undefined as KT | undefined,
    owning: undefined as RK.WasmWgpuRenderKernel | undefined,
    ct: undefined as DirectCanvasTarget | undefined,
    cf: undefined as { id: RK.TextureId; width: number; height: number } | undefined,
    dev: undefined as GPUDevice | undefined,
    sr: undefined as SR | undefined,
    mainSrc: undefined as RK.KernelSceneSource | undefined,
    auxSrc: undefined as RK.KernelSceneSource | undefined,
    auxAb: undefined as AB.ThinThreeAssetBridge | undefined,
    auxSync: undefined as SS.ThinThreeSceneSync | undefined,
    retScene: undefined as Obj | undefined,
    vf: undefined as RK.FroxelVolumetricFogFeatureHandle | undefined,
    post: undefined as PostFeatureAdapter | undefined,
    lastSync: undefined as SS.ThreeRuntimeSyncOutput['stats'] | undefined,
    lastDisp: undefined as { id: RK.TextureId; width: number; height: number } | undefined,
    shadowRt: undefined as RT | undefined,
    shadowTexId: undefined as RK.TextureId | undefined,
    bootMs: performance.now(),
  };

  constructor(
    optsOrHost: ThinRendererFacadeOptions | WebGPURenderer,
    params?: WebGPURendererParameters,
  ) {
    if ('assetBackend' in optsOrHost) {
      this.assets = new AB.ThinThreeAssetBridge(optsOrHost.assetBackend);
      this.sceneSync = new SS.ThinThreeSceneSync(this.slabs);
      this.flushTarget = optsOrHost.transformFlushTarget;
      const pk = optsOrHost.pipelineKind ?? 'mobile-1pass-forward';
      this.pipeline =
        pk === 'mobile-1pass-forward'
          ? RK.createMobile1PassForwardPipeline({
              fusedNativeUiBg: optsOrHost.fusedNativeUiBg ?? true,
            })
          : pk === 'deferred'
            ? RK.createDeferredPipeline()
            : RK.createDesktopForwardPipeline();
    } else {
      this.host = optsOrHost;
      this.params = params;
      this.pipeline = RK.createMobile1PassForwardPipeline({ fusedNativeUiBg: true });
      const earlyKernel = params?.forgeax?.kernel;
      if (earlyKernel) {
        const fg = params?.forgeax;
        const baseFmt: GPUTextureFormat = fg?.outputFormat ?? 'rgba8unorm';
        this.inspectTarget(earlyKernel, fg?.outputFormat, fg?.headless ?? false, baseFmt);
      }
    }
  }

  get framesSubmitted(): number {
    return this.st.sr ? this.st.sr.stats().framesSubmitted : this.st.fi;
  }
  get isReady(): boolean {
    return !this.disp && this.st.sr !== undefined;
  }
  get pipelineRenderer() {
    return this.st.sr;
  }
  get supportsNativeEnvPrefilter(): boolean {
    return (
      (this.st.sr as { supportsNativeEnvPrefilter?: boolean } | undefined)
        ?.supportsNativeEnvPrefilter === true
    );
  }
  get gpuDeviceLimits() {
    const l = this.st.dev?.limits?.maxTextureArrayLayers ?? this.st.maxLayers;
    return l ? { maxTextureArrayLayers: l } : undefined;
  }
  setSize = (w: number, h: number) => {
    this.st.w = Math.max(1, Math.floor(w));
    this.st.h = Math.max(1, Math.floor(h));
  };
  setStaticAuditMode = (m: StaticAuditMode) => setStaticAuditMode(m);
  addRenderFeature(f: RK.RenderPathFeature): this {
    this.pipeline.register(f);
    return this;
  }

  renderFrame(
    root: SS.ThreeObject3DLike,
    graph: RK.RenderPathGraphSink,
    elapsedSeconds = 0,
  ): ThinRenderFrameReport {
    this.st.fi += 1;
    this.assets.beginFrame();
    const syncStats = this.sceneSync.sync(
      root,
      this.flushTarget as RK.SlabTransformFlushTarget,
      (rec) => {
        if (rec.object.geometry)
          this.assets.ensureGeometry(rec.object.geometry as AB.ThreeGeometryLike);
        if (!rec.object.material) return;
        for (const m of [rec.object.material].flat()) {
          this.assets.ensureMaterial(m as AB.ThreeMaterialLike);
          this.tsl.compileMaterial(m as Record<string, unknown>);
        }
      },
    );
    const activeFeatures = this.pipeline.recordFrame({
      pipelineKind: this.pipeline.kind,
      width: this.st.w,
      height: this.st.h,
      frameIndex: this.st.fi,
      elapsedSeconds,
      resources: {},
      graph,
    });
    return { frameIndex: this.st.fi, syncStats, activeFeatures };
  }

  startInit(): void {
    this.initP = this.bootHost().catch((error: unknown) => {
      // Registration can fail after the standard renderer has allocated programs on a borrowed device.
      this.dispose();
      throw error;
    });
    void this.initP.catch(() => undefined);
  }

  private buildRecorderObserver(
    fg: WebGPURendererParameters['forgeax'],
    canvas: HTMLCanvasElement | OffscreenCanvas | undefined,
  ) {
    const recOn = this.isWgpu ? fg?.rhiDebug !== false : fg?.rhiDebug === true;
    if (!recOn) return undefined;
    return {
      deviceCreated: async (dev: GPUDevice) => {
        const { attachGpuDeviceRecorder } = await import('@forgeax/engine-rhi-debug');
        const surf =
          (canvas?.getContext('webgpu') as GPUCanvasContext | null | undefined) ?? undefined;
        const att = await attachGpuDeviceRecorder(dev, surf ? { surface: surf } : {});
        if (this.rec) await this.rec.dispose();
        this.rec = att.unwrap();
      },
      journalBudgetBytes: 64 * 1024 * 1024,
      journalCreated: async (
        rd: Parameters<
          NonNullable<
            NonNullable<
              Parameters<typeof RK.WasmWgpuRenderKernel.createForCanvas>[3]
            >['gpuDeviceObserver']
          >['journalCreated'] &
            ((...args: never[]) => unknown)
        >[0],
      ) => {
        const { createKernelJournalRecorder } = await import('@forgeax/engine-rhi-debug');
        if (this.rec) await this.rec.dispose();
        this.rec = createKernelJournalRecorder(rd);
      },
    };
  }

  private async openWasm(
    fg: WebGPURendererParameters['forgeax'],
    canvas: HTMLCanvasElement | OffscreenCanvas | undefined,
    forceGl = false,
  ) {
    const okC =
      canvas === undefined ||
      (typeof HTMLCanvasElement !== 'undefined' && canvas instanceof HTMLCanvasElement) ||
      (typeof OffscreenCanvas !== 'undefined' && canvas instanceof OffscreenCanvas);
    if (!okC) {
      throw notReady(
        'WebGPURenderer canvas',
        'pass an HTMLCanvasElement or OffscreenCanvas, or set forgeax.headless',
      );
    }
    const sel = await import('@forgeax/engine-runtime/internal/backend-selection');
    const backend = forceGl
      ? 'webgl2'
      : await sel.selectKernelDeviceBackend({
          renderBackend: fg?.renderer?.renderBackend,
          androidBackendPolicy: this.host?.androidBackendPolicy ?? 'permissive',
        });
    const mod = await sel.loadKernelWasmModule(backend);
    if (!mod.ok)
      throw notReady(
        'WebGPURenderer kernel',
        `the render-wasm kernel payload could not be loaded: ${mod.reason}`,
      );
    this.isWgpu = backend === 'webgpu';
    this.api = this.isWgpu ? 'WebGPU' : 'WebGL 2';
    type CreateOpts = NonNullable<Parameters<typeof RK.WasmWgpuRenderKernel.createForCanvas>[3]>;
    const wk = await RK.WasmWgpuRenderKernel.createForCanvas(
      mod.module as Parameters<typeof RK.WasmWgpuRenderKernel.createForCanvas>[0],
      canvas ?? null,
      backend,
      AB.clean<CreateOpts>({
        surfaceAlphaMode: this.host?.alpha === false ? 'opaque' : 'premultiplied',
        gpuDeviceObserver: this.buildRecorderObserver(fg, canvas),
      }),
    );
    this.st.owning = wk;
    this.gpuBackendKind = backend === 'webgpu' ? 'webgpu' : 'wgpu-webgl2';
    this.st.dev = (wk.assets as KA).nativeGpuDevice?.();
    this.bindDeviceEvents(wk);
    return wk;
  }

  private bindDeviceEvents(wk?: RK.WasmWgpuRenderKernel): void {
    const fire = (reason: string, message: string, orig: unknown) => {
      this.st.lost = true;
      if (!this.disp) {
        this.host?.onDeviceLost({
          api: 'WebGPU',
          reason: reason as GPUDeviceLostReason,
          message,
          originalEvent: orig as GPUDeviceLostInfo,
        });
      }
    };
    if (this.st.dev) {
      this.st.feats = new Set(this.st.dev.features as ReadonlySet<string>);
      const info = (
        this.st.dev as GPUDevice & {
          adapterInfo?: GPUAdapterInfo & { isFallbackAdapter?: boolean };
        }
      ).adapterInfo;
      if (info) {
        this.gpuAdapterInfo = {
          vendor: info.vendor,
          architecture: info.architecture,
          device: info.device,
          description: info.description,
          isFallbackAdapter: info.isFallbackAdapter === true,
        };
      }
      const nativeDev = this.st.dev;
      void nativeDev.lost.then(
        (ev) => fire(ev.reason ?? 'unknown', ev.message ?? '', ev),
        () => undefined,
      );
      const onUncaptured = (event: Event) => {
        if (this.disp) return;
        const errEvent = event as GPUUncapturedErrorEvent;
        const err = errEvent.error;
        this.host?.onError?.({
          api: 'WebGPU',
          type: err?.constructor?.name ?? 'GPUError',
          message: err?.message ?? String(err),
          originalEvent: errEvent,
        });
      };
      if (typeof nativeDev.addEventListener === 'function') {
        nativeDev.addEventListener('uncapturederror', onUncaptured);
        this.uncapturedErrCleanup = () => {
          nativeDev.removeEventListener('uncapturederror', onUncaptured);
        };
      }
    } else {
      void wk?.deviceLost?.then((ev) => fire(ev.reason, ev.message, ev));
    }
  }

  private async bootHost(): Promise<void> {
    await Promise.resolve();
    if (this.disp || this.st.sr) return;
    const fg = this.params?.forgeax;
    const canvas = this.params?.canvas;
    const hl = fg?.headless ?? (canvas === undefined && fg?.kernel === undefined);
    this.st.ct = fg?.createCanvasTarget?.();
    const extTarget = this.st.ct?.kernel ?? fg?.kernel;
    const baseFmt: GPUTextureFormat = fg?.outputFormat ?? 'rgba8unorm';
    if (extTarget) {
      const headless = fg?.headless ?? false;
      this.setupPipeline(
        extTarget,
        headless,
        this.inspectTarget(extTarget, fg?.outputFormat, headless, baseFmt),
        fg,
      );
      return;
    }
    const surfCanvas = hl ? undefined : canvas;
    const isHeadless = hl || canvas === undefined;
    try {
      const wk = await this.openWasm(fg, surfCanvas);
      this.setupPipeline(
        wk,
        isHeadless,
        isHeadless ? baseFmt : (wk.surfaceFormat() ?? baseFmt),
        fg,
      );
    } catch (err) {
      const prevB = this.isWgpu ? 'webgpu' : 'webgl2';
      this.st.owning?.dispose();
      this.st.owning = undefined;
      const sel = await import('@forgeax/engine-runtime/internal/backend-selection');
      if (
        sel.mayRetryKernelOnWebGl2(
          fg?.renderer?.renderBackend,
          prevB,
          err instanceof Error ? err.message : String(err),
        )
      ) {
        const wk = await this.openWasm(fg, surfCanvas, true);
        this.setupPipeline(
          wk,
          isHeadless,
          isHeadless ? baseFmt : (wk.surfaceFormat() ?? baseFmt),
          fg,
        );
        return;
      }
      if (this.rec) (await this.rec.dispose()).unwrap();
      throw err;
    }
  }

  private populateNativeStatsFeatures(
    feats: Set<string>,
    v: {
      surfaceFormat?: string;
      textureCompressionBc?: boolean;
      textureCompressionEtc2?: boolean;
      textureCompressionAstc?: boolean;
      timestampQuery?: boolean;
    },
    fmt: string,
  ): void {
    if (v.textureCompressionAstc) feats.add('texture-compression-astc');
    if (v.textureCompressionEtc2) feats.add('texture-compression-etc2');
    if (v.textureCompressionBc) feats.add('texture-compression-bc');
    if (v.timestampQuery) feats.add('timestamp-query');
    if (this.nativeBackendName && this.nativeBackendName !== 'Gl') {
      feats.add('float32-filterable');
      feats.add('float32-blendable');
      if ((v.surfaceFormat ?? fmt).startsWith('bgra8unorm')) feats.add('bgra8unorm-storage');
    }
  }

  private inspectTarget(
    target: KT,
    reqFmt: GPUTextureFormat | undefined,
    headless: boolean,
    outFmt: GPUTextureFormat,
  ): GPUTextureFormat {
    let fmt = outFmt;
    const st = (
      target as {
        getThreadStats?: () => {
          ok: boolean;
          value?: {
            backendName?: string;
            surfaceFormat?: string;
            maxTextureArrayLayers?: number;
            textureCompressionBc?: boolean;
            textureCompressionEtc2?: boolean;
            textureCompressionAstc?: boolean;
            timestampQuery?: boolean;
          };
        };
      }
    ).getThreadStats?.();
    const feats = new Set<string>();
    const dev = (target.assets as KA | undefined)?.nativeGpuDevice?.();
    if (dev) {
      this.st.dev = dev;
      if (dev.features && Symbol.iterator in Object(dev.features)) {
        for (const f of dev.features as ReadonlySet<string>) feats.add(f);
      }
      this.gpuBackendKind ??= 'webgpu';
    }
    if (st?.ok && st.value) {
      this.nativeBackendName = st.value.backendName || undefined;
      this.gpuBackendKind = this.nativeBackendName === 'Gl' ? 'wgpu-webgl2' : 'wgpu-native';
      if (this.nativeBackendName) {
        this.isWgpu = this.nativeBackendName !== 'Gl';
        this.api = RK.resolveBackendApiLabel(this.nativeBackendName);
      }
      if (!headless && reqFmt === undefined && st.value.surfaceFormat)
        fmt = st.value.surfaceFormat as GPUTextureFormat;
      if (st.value.maxTextureArrayLayers) this.st.maxLayers = st.value.maxTextureArrayLayers;
      this.populateNativeStatsFeatures(feats, st.value, fmt);
    }
    if (feats.size > 0 || dev) this.st.feats = feats;
    return fmt;
  }

  private setupPipeline(
    target: KT,
    headless: boolean,
    outFmt: GPUTextureFormat,
    fg: WebGPURendererParameters['forgeax'],
  ): void {
    if (this.disp) {
      this.st.owning?.dispose();
      return;
    }
    const reqHdr =
      typeof (target as { getThreadStats?: unknown }).getThreadStats === 'function' ||
      this.st.owning?.supportsHdrColorTargets() === true
        ? 'rgba16float'
        : undefined;
    const sr = unw(
      RK.KernelStandardSceneRenderer.create(
        target,
        AB.clean<NonNullable<Parameters<typeof RK.KernelStandardSceneRenderer.create>[1]>>({
          headless,
          outputFormat: outFmt,
          hdrFormat: reqHdr,
          shadowMapSize: fg?.shadowMapSize,
        }),
      ),
    );
    const renderPlugins = fg?.renderPlugins ?? [standard3dBrowserPlugin(fg?.targetCapabilities)];
    RK.mountRenderPluginsSync(sr.slots, renderPlugins, fg?.targetCapabilities);
    let mainSrc: RK.KernelSceneSource;
    try {
      mainSrc = unw(sr.createSceneSource('three'));
    } catch (e) {
      sr.dispose();
      throw e;
    }
    Object.assign(this.st, {
      kernel: target,
      sr,
      mainSrc,
      headless,
      outFmt,
      hdrFmt: reqHdr ?? (sr.supportsScene4Bgl ? 'rgba16float' : 'rgba8unorm'),
    });
    this.assets = this.createAssetBridge(mainSrc, sr);
    this.sceneSync = new SS.ThinThreeSceneSync(mainSrc, this.assets);
    sr.setTrimHook(() => this.releaseRetainedViews());
    const ka = target.assets as KA;
    for (const f of fg?.kernelFeatures ?? []) this.registerFeature(f);
    const vfFactory = sr.slots.get('volumetric-fog');
    const vf =
      vfFactory === undefined
        ? undefined
        : vfFactory(ka, {
            name: 'three.volumetric-fog',
            stage: 'after-transparent',
            hdrFormat: this.st.hdrFmt,
            historyPool: sr.historyPool,
            enabled: false,
          });
    if (vf?.ok) {
      this.st.vf = vf.value;
      sr.registerFeature(vf.value.feature);
      sr.setFeatureEnabled(vf.value.featureName, false);
    }
    this.st.post = new PostFeatureAdapter({
      assets: ka,
      hdrFormat: this.st.hdrFmt,
      outputFormat: this.st.outFmt,
      resolveExternalTexture: (t: Tex) => {
        const rt = this.assets.ensureRuntimeTexture(t);
        return rt
          ? {
              textureId: rt.textureId,
              isDepthTexture: (t as { isDepthTexture?: boolean }).isDepthTexture === true,
            }
          : undefined;
      },
    });
    sr.registerFeature(this.st.post.kernelFeature);
    sr.setFeatureEnabled(this.st.post.kernelFeature.name, false);
  }

  private createAssetBridge = (src: RK.KernelSceneSource, sr: SR) =>
    new AB.ThinThreeAssetBridge(
      Object.assign(src, {
        updateTexture: (inp: RK.KernelStandardTextureInput) =>
          sr.updateTexture({
            ...inp,
            key: (src as unknown as { scopeKey(k: string): string }).scopeKey(String(inp.key)),
          }),
      }),
      {
        tslBuilder: this.tsl,
        maxTextureDimension2D: this.st.dev?.limits?.maxTextureDimension2D ?? 16384,
        supportsNativeEnvPrefilter: this.supportsNativeEnvPrefilter,
        opaqueDepthProvider: () => {
          const r = sr.ensureOpaqueDepthSnapshotTexture(this.st.w, this.st.h);
          return r.ok ? r.value : undefined;
        },
        resolvePreserveOpaqueAlpha: () => {
          const isOff = (this.host?.getRenderTarget() ?? null) !== null;
          const hostF = !isOff && Boolean(this.st.ct || this.params?.forgeax?.presentCanvas);
          return this.shouldPreserveMainOpaqueAlpha(isOff, this.st.postOn, hostF);
        },
        flipYRenderTargetBaseColor: this.host
          ? this.host.coordinateSystem !== THREE.WebGPUCoordinateSystem
          : false,
      },
    );

  private ensureAux() {
    if (!this.st.auxSync || !this.st.auxAb) {
      const sr = this.st.sr as SR;
      this.st.auxSrc = unw(sr.createSceneSource('three-aux'));
      this.st.auxAb = this.createAssetBridge(this.st.auxSrc, sr);
      this.st.auxSync = new SS.ThinThreeSceneSync(this.st.auxSrc, this.st.auxAb);
    }
    return { sync: this.st.auxSync, assets: this.st.auxAb };
  }

  private resolveViewRects(
    rt: RT | null,
    ct: CanvasTarget,
    w: number,
    h: number,
  ): { viewport?: Rect | undefined; scissor?: Rect | undefined } {
    if (rt !== null) return RK.resolveOffscreenViewRects(rt);
    const css = ct.getSize(this.vec2Scr);
    const scOn = ct.getScissorTest();
    return RK.resolveCanvasViewRects(
      ct.getPixelRatio(),
      css.x,
      css.y,
      ct.getViewport(this.vec4ScrA),
      scOn,
      scOn ? ct.getScissor(this.vec4ScrB) : undefined,
      w,
      h,
      () => unsupported('Clearing with a scissor box outside the viewport is unsupported').unwrap(),
    );
  }

  private runIsolatedScenePasses(
    plan: TslPostGraphPlan,
    ka: KA,
    sr: SR,
    w: number,
    h: number,
  ): void {
    if (!this.st.post) return;
    for (const iso of plan.isolatedScenePasses) {
      const iw = Math.max(1, Math.round(w * (iso.scale || 1)));
      const ih = Math.max(1, Math.round(h * (iso.scale || 1)));
      const k = `iso-${iso.index}`;
      let rt = this.isoTargets.get(k);
      if (!rt || rt.width !== iw || rt.height !== ih) {
        rt?.dispose();
        rt = new THREE.RenderTarget(iw, ih, { type: THREE.HalfFloatType });
        this.isoTargets.set(k, rt);
      }
      this.submitScene(iso.scene, iso.camera, { width: iw, height: ih, rt });
      const tid = this.targetPool.ensure(rt, ka, sr, this.assets, 0).tids[0];
      if (tid !== undefined) this.st.post.setIsolatedSceneTexture(iso.index, tid);
    }
  }

  private syncPostAndFog(
    sr: SR,
    ka: KA,
    scene: Obj,
    cam: Cam,
    w: number,
    h: number,
    isOff: boolean,
    tm: THREE.ToneMapping,
    exp: number,
    post?: ThreePostProcessing,
  ) {
    const postPlan = (!isOff ? (post?.postPlan ?? post?.tslPostGraph) : undefined) as
      | TslPostGraphPlan
      | undefined;
    if (postPlan) this.runIsolatedScenePasses(postPlan, ka, sr, w, h);
    let postOn = false;
    if (this.st.post) {
      const ps = this.st.post.sync(postPlan, cam, tm, exp);
      postOn = ps.enabled;
      if (ps.topologyChanged && this.st.postOn && ps.enabled)
        sr.setFeatureEnabled(this.st.post.kernelFeature.name, false);
      if (ps.enabled !== this.st.postOn || ps.topologyChanged) {
        this.st.postOn = ps.enabled;
        sr.setFeatureEnabled(this.st.post.kernelFeature.name, ps.enabled);
      }
    }
    const vf = !isOff && scene instanceof THREE.Scene ? this.host?.st.vf?.get(scene) : undefined;
    const vfOn = Boolean(vf?.length && this.st.vf);
    if (this.st.vf) {
      if (vfOn && vf) {
        this.st.vf.configureExtent(w, h);
        this.st.vf.setMedia(
          vf
            .slice(0, RK.MAX_FROXEL_VOLUMETRIC_OWNERS)
            .map((m) =>
              RK.mapVolumetricFogMediumInput(m as unknown as RK.GenericVolumetricFogMediumLike),
            ),
        );
      }
      if (vfOn !== this.st.vfOn) {
        this.st.vfOn = vfOn;
        sr.setFeatureEnabled(this.st.vf.featureName, vfOn);
      }
    }
    return { postOn, vfOn, postPlan };
  }

  private pickSampleCount(rt: RT | null, postPlan?: TslPostGraphPlan): 1 | 4 {
    if (rt !== null) return rt.samples > 1 ? 4 : 1;
    const ls = postPlan?.primaryPassOptions?.samples;
    if (typeof ls === 'number') return ls > 1 ? 4 : 1;
    return postPlan?.primarySampleCount ?? (this.host?.samples === 4 ? 4 : 1);
  }

  private checkRenderTargetCaps(rt: RT, host: WebGPURenderer): void {
    const texs = rt.textures.length > 0 ? rt.textures : [rt.texture];
    if (
      texs.some((t) => t.type === THREE.FloatType) &&
      (!this.hasFeature('float32-filterable') || !this.hasFeature('float32-blendable'))
    ) {
      unsupported(
        'FloatType render targets require float32-filterable and float32-blendable',
      ).unwrap();
    }
    if (
      rt.scissorTest &&
      host.autoClear &&
      (host.autoClearColor || host.autoClearDepth || host.autoClearStencil)
    ) {
      unsupported('Clearing inside a scissor box is unsupported').unwrap();
    }
  }

  private extractCameraForFrame(
    host: WebGPURenderer,
    scene: Obj,
    camera: Cam,
    req: RenderReq,
    isOff: boolean,
    postOn: boolean,
    tm: THREE.ToneMapping,
    exp: number,
    sampleCount: 1 | 4,
    cOp: 'clear' | 'load',
    dOp: 'clear' | 'load',
    rects: { viewport?: Rect | undefined; scissor?: Rect | undefined },
    outCs: string,
    honorTm?: boolean,
  ) {
    const hide = postOn || isOff;
    const cf = host.st.fx?.get(camera);
    const p0 = (
      host as unknown as { clippingPlanes?: readonly { normal: THREE.Vector3; constant: number }[] }
    ).clippingPlanes?.[0];
    return SS.extractDirectCameraInput(
      camera,
      scene,
      this.vpScr,
      AB.clean<SS.ExtractCameraOptions>({
        clearColor: req.clearColor ?? host.st.cc,
        clearAlpha: req.clearAlpha ?? host.st.ca,
        toneMapping: tm,
        toneMappingExposure: exp,
        isRenderTarget: isOff,
        clearColorOp: cOp,
        clearDepthOp: dOp,
        viewport: rects.viewport,
        scissor: rects.scissor,
        clippingPlane: p0 ? [p0.normal.x, p0.normal.y, p0.normal.z, p0.constant] : undefined,
        outputColorSpace: outCs === 'display-p3' ? 'display-p3' : 'srgb',
        honorMaterialToneMapped: honorTm || undefined,
        premultipliedAlpha: !isOff && host.alpha !== false,
        sampleCount,
        ao: hide || !req.post?.ao ? undefined : { enabled: true, ...req.post.ao },
        bloom:
          hide || !req.post?.bloom
            ? undefined
            : {
                enabled: true,
                threshold: req.post.bloom.threshold,
                intensity: req.post.bloom.intensity / 3,
                radius: req.post.bloom.radius,
              },
        fxaa: hide ? false : (req.post?.fxaa ?? cf?.fxaa),
        outputEffects: hide
          ? undefined
          : RK.mergeStandardOutputEffects(
              cf,
              req.post?.outputEffects,
              this.framesSubmitted * 0.016,
            ),
      }),
    );
  }

  private buildEnvironmentFields(scene: Obj, ab: AB.ThinThreeAssetBridge) {
    const env = SS.extractDirectEnvironmentTexture(scene);
    const bg = SS.extractDirectBackgroundInfo(scene);
    const ec =
      env.texture && env.intensity > 0 ? ab.ensureEnvironmentCubemap(env.texture) : undefined;
    const bc = bg.texture && bg.isEnvironment ? ab.ensureEnvironmentCubemap(bg.texture) : undefined;
    const b2 = bg.texture && !bg.isEnvironment ? ab.ensureRuntimeTexture(bg.texture) : undefined;
    return {
      hasEnv: ec !== undefined,
      fields: {
        fog: SS.extractDirectFogInput(scene),
        backgroundTextureId: b2?.textureId,
        backgroundCubeTextureId: bc?.textureId,
        backgroundCubeMipCount: bc?.mipCount,
        backgroundCubePrefiltered: bc?.prefiltered,
        backgroundBlurriness: bc ? bg.blurriness : undefined,
        backgroundIntensity: b2 || bc ? bg.intensity : undefined,
        backgroundRotationRows: bg.rotationRows,
        envCubeTextureId: ec?.textureId,
        envCubeIntensity: ec ? env.intensity : undefined,
        envCubeMipCount: ec?.mipCount,
        envCubePrefiltered: ec?.prefiltered,
        envCubeRotation: 'rotationQuat' in env ? env.rotationQuat : undefined,
      },
    };
  }

  private resolveSubmitTarget(host: WebGPURenderer, sr: SR, ka: KA, req: RenderReq) {
    const isInt = req.rt !== undefined;
    const rt = isInt ? (req.rt ?? null) : host.getRenderTarget();
    if (rt !== null && !isInt) this.checkRenderTargetCaps(rt, host);
    const rawMip = isInt ? 0 : host.getActiveMipmapLevel();
    const face = isInt ? 0 : host.getActiveCubeFace();
    const rtE = rt ? this.targetPool.ensure(rt, ka, sr, this.assets, rawMip) : undefined;
    const mip = rtE
      ? Math.max(0, Math.min(Math.max(0, (rtE.mips[0] ?? 1) - 1), Math.floor(rawMip)))
      : 0;
    const dbs = host.getCanvasTarget().getDrawingBufferSize(this.vec2Scr);
    const w = rtE ? Math.max(1, rtE.w >>> mip) : Math.max(1, Math.floor(req.width ?? dbs.x));
    const h = rtE ? Math.max(1, rtE.h >>> mip) : Math.max(1, Math.floor(req.height ?? dbs.y));
    const hostF =
      !rtE && (this.st.ct || this.params?.forgeax?.presentCanvas)
        ? this.ensureCanvasTex(w, h, ka)
        : undefined;
    return { isInt, rt, rtE, isOff: rtE !== undefined, mip, face, w, h, hostF };
  }

  private resolveSubmitColorContext(host: WebGPURenderer, req: RenderReq, isOff: boolean) {
    const ctx =
      !isOff && req.post?.toneMapping === undefined && host.contextNode != null
        ? resolveContextNodeOutput(host.contextNode, host.toneMapping, host.outputColorSpace)
        : undefined;
    return {
      tm: req.toneMapping ?? req.post?.toneMapping ?? ctx?.toneMapping ?? host.toneMapping,
      exp: req.exposure ?? req.post?.toneMappingExposure ?? host.toneMappingExposure,
      outCs: ctx?.outputColorSpace ?? host.outputColorSpace,
      honorTm: ctx?.honorMaterialToneMapped,
    };
  }

  private resolveClearOps(
    host: WebGPURenderer,
    isInt: boolean,
  ): { cOp: 'clear' | 'load'; dOp: 'clear' | 'load' } {
    return {
      cOp: isInt || (host.autoClear && host.autoClearColor) ? 'clear' : 'load',
      dOp: isInt || (host.autoClear && host.autoClearDepth) ? 'clear' : 'load',
    };
  }

  submitScene(scene: Obj, camera: Cam, req: RenderReq = {}): RK.FrameSubmitReceipt {
    const host = this.host as WebGPURenderer;
    const sr = this.st.sr as SR;
    const ka = (this.st.kernel as KT).assets as KA;
    const trg = this.resolveSubmitTarget(host, sr, ka, req);
    this.setSize(trg.w, trg.h);
    const col = this.resolveSubmitColorContext(host, req, trg.isOff);
    const pf = this.syncPostAndFog(
      sr,
      ka,
      scene,
      camera,
      trg.w,
      trg.h,
      trg.isOff,
      col.tm,
      col.exp,
      req.post,
    );
    const useAux = trg.isOff && this.st.retScene !== undefined && scene !== this.st.retScene;
    if (!trg.isOff) this.st.retScene = scene;
    const pair = useAux ? this.ensureAux() : { sync: this.sceneSync, assets: this.assets };
    pair.assets.setGBufferActive(pf.postPlan?.usesGBuffer === true);
    const envB = this.buildEnvironmentFields(scene, pair.assets);
    const useAsync =
      !trg.isOff &&
      !trg.hostF &&
      !pf.postOn &&
      req.ticket === undefined &&
      sr.supportsPipelinedAsync;
    const rects = trg.isInt
      ? {}
      : this.resolveViewRects(trg.rt, host.getCanvasTarget(), trg.w, trg.h);
    const sampleCount = trg.isInt ? 1 : this.pickSampleCount(trg.rt, pf.postPlan);
    const { cOp, dOp } = this.resolveClearOps(host, trg.isInt);
    const cb = this.extractCameraForFrame(
      host,
      scene,
      camera,
      req,
      trg.isOff,
      pf.postOn,
      col.tm,
      col.exp,
      sampleCount,
      cOp,
      dOp,
      rects,
      col.outCs,
      col.honorTm,
    );
    const sync = this.syncSceneForSubmit(
      host,
      pair.sync,
      sr,
      scene,
      camera,
      req,
      trg.w,
      trg.h,
      rects.viewport,
      trg.isOff,
      pf.postOn,
      trg.hostF,
      useAux,
      envB.hasEnv,
      useAsync,
      cb.viewProj,
    );
    const cam = this.finalizeSubmitCamera(cb, sync, useAux);
    const receipt = this.commitFrameInput(
      sr,
      trg,
      pf,
      cam,
      sync,
      envB.fields,
      pair.assets.usedViewportDepthThisFrame,
      useAux,
      useAsync,
      sampleCount,
      cOp,
      dOp,
      req.ticket,
    );
    if (!trg.isOff && !useAux) {
      const shadowsOn = req.shadowOn ?? host.shadowMap.enabled;
      if (shadowsOn && !sync.skipShadowRender) pair.sync.consumePendingShadowUpdates();
      this.syncPrimaryShadowMapProxy(sr, sync.primaryShadowLight);
    }
    return receipt;
  }

  private syncPrimaryShadowMapProxy(
    sr: SR,
    primaryLight: THREE.DirectionalLight | undefined,
  ): void {
    const sh = primaryLight?.shadow as
      | (THREE.DirectionalLightShadow & { map: RT | null })
      | undefined;
    const shTex = sh ? sr.getPrimaryDirShadowTexture() : undefined;
    if (!sh || !shTex) return;
    let rt = this.st.shadowRt;
    const resized = !rt || rt.width !== shTex.width || rt.height !== shTex.height;
    if (resized) {
      rt?.dispose();
      rt = new THREE.RenderTarget(shTex.width, shTex.height, { depthBuffer: false });
      (rt.texture as THREE.Texture & { isDepthTexture?: boolean }).isDepthTexture = true;
      this.st.shadowRt = rt;
    }
    if (resized || this.st.shadowTexId !== shTex.textureId) {
      this.st.shadowTexId = shTex.textureId;
      this.assets.registerExternalTargetTexture(
        (rt as RT).texture,
        'three.primary-dir-shadow',
        shTex.textureId,
        false,
      );
    }
    sh.map = rt as RT;
    const shNode = (primaryLight?.userData as { _shadowNode?: { shadowMap?: unknown } } | undefined)
      ?._shadowNode;
    if (shNode) shNode.shadowMap = rt;
  }

  private shouldPreserveMainOpaqueAlpha(isOff: boolean, postOn: boolean, hostF: unknown): boolean {
    return Boolean(
      !isOff &&
        !postOn &&
        !hostF &&
        this.host?.alpha === false &&
        !this.hasNonPresentOverlayExtFeature(),
    );
  }

  private hasNonPresentOverlayExtFeature(): boolean {
    for (const f of this.extFeatures.values()) {
      if (f.enabled === false) continue;
      if (
        (f.stage === 'before-present' || f.stage === 'after-post') &&
        f.needsOutputDepth !== true
      ) {
        continue;
      }
      return true;
    }
    return false;
  }

  private hasDepthConsumingExtFeature(): boolean {
    for (const f of this.extFeatures.values()) {
      if (f.enabled === false) continue;
      if (
        f.stage === 'before-transparent' ||
        f.stage === 'after-transparent' ||
        f.needsOutputDepth === true
      ) {
        return true;
      }
    }
    return false;
  }

  private finalizeSubmitCamera(
    cb: RK.KernelStandardCameraInput,
    sync: SS.ThreeRuntimeSyncOutput,
    useAux: boolean,
  ): RK.KernelStandardCameraInput {
    return AB.clean<RK.KernelStandardCameraInput>({
      ...cb,
      cullMask: useAux ? AUX_LAYER : ((cb.cullMask ?? 0xffff_ffff) & ~AUX_LAYER) >>> 0,
      clippingPlane: cb.clippingPlane ?? sync.clippingPlane,
      clippingPlane1: cb.clippingPlane1 ?? sync.clippingPlane1,
      clipIntersection: cb.clipIntersection ?? (sync.clipIntersection || undefined),
      transparentQueueCount: sync.transparentQueueCount,
      transmissionPreEnd: sync.transmissionPreEnd,
      transmissionBackEnd: sync.transmissionBackEnd,
      hasTransmission: sync.hasTransmission || undefined,
      hasRoughTransmission: sync.hasRoughTransmission || undefined,
    });
  }

  private syncSceneForSubmit(
    host: WebGPURenderer,
    syncTarget: SS.ThinThreeSceneSync,
    sr: SR,
    scene: Obj,
    camera: Cam,
    req: RenderReq,
    w: number,
    h: number,
    vp: Rect | undefined,
    isOff: boolean,
    postOn: boolean,
    hostF: unknown,
    useAux: boolean,
    hasEnv: boolean,
    useAsync: boolean,
    cameraViewProj: Float32Array,
  ): SS.ThreeRuntimeSyncOutput {
    const preserveOpaqueAlpha = this.shouldPreserveMainOpaqueAlpha(isOff, postOn, hostF);
    if (!isOff) this.assets.prewarmPersistedSurfaceShaders(preserveOpaqueAlpha);
    return unw(
      syncTarget.syncScene(
        scene,
        AB.clean<SS.ThreeRuntimeSyncOptions>({
          shadowMapEnabled: (req.shadowOn ?? host.shadowMap.enabled) && !useAux,
          shadowMapAutoUpdate: host.shadowMap.autoUpdate || host.shadowMap.needsUpdate,
          shadowMapType: host.shadowMap.type,
          updateMatrices: req.updateMatrices ?? true,
          overrideMaterial: (scene as THREE.Scene).overrideMaterial,
          cameraMatrixWorld: camera.matrixWorld.elements,
          cameraMatrixWorldInverse: camera.matrixWorldInverse.elements,
          cameraProjectionMatrix: camera.projectionMatrix.elements,
          cameraViewProj,
          viewportWidth: vp?.[2] ?? w,
          viewportHeight: vp?.[3] ?? h,
          pixelRatio: host.getPixelRatio(),
          cameraIsOrthographic:
            (camera as { isOrthographicCamera?: boolean }).isOrthographicCamera === true,
          preserveOpaqueAlpha,
          cameraLayerMask: camera.layers.mask >>> 0,
          overrideLayerMask: useAux ? AUX_LAYER : undefined,
          skipEnvIrradianceFallback: hasEnv && sr.supportsScene4Bgl,
          deferCommitDelta: useAsync,
          sortObjects: host.sortObjects !== false,
          transparentSort: host.sortObjects !== false ? host.st.tSort : null,
        }),
      ),
    );
  }

  private commitFrameInput(
    sr: SR,
    trg: ReturnType<ThinRendererFacade['resolveSubmitTarget']>,
    pf: ReturnType<ThinRendererFacade['syncPostAndFog']>,
    camera: RK.KernelStandardCameraInput,
    sync: SS.ThreeRuntimeSyncOutput,
    envFields: Partial<AB.Loose<RK.KernelStandardExternalSceneFrameInput>>,
    usedDepth: boolean,
    useAux: boolean,
    useAsync: boolean,
    sampleCount: 1 | 4,
    colorOp: 'clear' | 'load',
    depthOp: 'clear' | 'load',
    ticket: number | undefined,
  ): RK.FrameSubmitReceipt {
    const fi = RK.buildKernelExternalFrameInput({
      width: trg.w,
      height: trg.h,
      mip: trg.mip,
      face: trg.face,
      rtEntry: trg.rtE,
      hostFrame: trg.hostF,
      postOn: pf.postOn,
      vfOn: pf.vfOn,
      hasExtFeatures: this.hasNonPresentOverlayExtFeature(),
      hasDepthExtFeatures: this.hasDepthConsumingExtFeature(),
      elapsedSeconds: Math.max(0, (performance.now() - this.st.bootMs) * 0.001),
      useAux,
      sampleCount,
      colorOp,
      depthOp,
      ticket,
      usedDepth,
      postUsesGBuffer: pf.postPlan?.usesGBuffer === true,
      postUsesDepth: pf.postPlan?.usesDepth === true,
      postGBufferNormalMode: pf.postPlan?.gbufferNormalMode,
      surfaceSize: this.params?.forgeax?.getSurfaceSize?.(),
      camera,
      sync,
      envFields,
    });
    const receipt = unw(
      useAsync ? sr.submitExternalSceneFrameAsync(fi) : sr.renderExternalSceneFrame(fi),
    );
    this.st.lastSync = sync.stats;
    this.st.queuedFrameId = receipt.queued ? receipt.frameId : undefined;
    this.st.counts = RK.resolveSubmittedFrameDrawCounts(
      receipt,
      receipt.queued === true,
      sr.supportsScene4Bgl,
      sync.fallbackDraws.length,
      sync.stats.triangleCount,
    );
    if (trg.hostF) {
      this.st.lastDisp = trg.hostF;
      this.st.ct?.present?.(trg.hostF);
      this.params?.forgeax?.presentCanvas?.(trg.hostF);
    }
    return receipt;
  }

  private ensureCanvasTex(w: number, h: number, ka: KA) {
    if (this.st.cf && this.st.cf.width === w && this.st.cf.height === h) return this.st.cf;
    if (this.st.cf) ka.destroyTexture(this.st.cf.id);
    this.st.cf = {
      id: unw(
        ka.createTexture({
          width: w,
          height: h,
          format: RK.gpuTextureFormatToCode(this.st.outFmt),
          usage: 0x15,
          label: 'three.canvas.frame',
        }),
      ),
      width: w,
      height: h,
    };
    return this.st.cf;
  }

  async readTicket(ticketId: number): Promise<RK.KernelReadbackResult> {
    return RK.normalizeBgraReadbackResult(unw(await (this.st.sr as SR).readbackTicket(ticketId)));
  }
  nextTicket = (): number => this.st.ticket++;
  readbackLastDisplay = () =>
    RK.executeLastDisplayReadback(this.st.kernel, this.st.sr, this.st.lastDisp, this.st.ticket++);
  readRenderTargetPixelsAsync = (
    rt: RT,
    x: number,
    y: number,
    w: number,
    h: number,
    ti = 0,
    face = 0,
    mip = 0,
  ) =>
    this.targetPool.readPixels(
      rt,
      [x, y, w, h],
      ti,
      face,
      mip,
      (this.st.kernel as KT).assets as KA,
      this.st.sr as SR,
      this.assets,
      this.st.kernel as KT,
      () => this.st.ticket++,
      (_k, detail) => invalid(detail).unwrap(),
    );

  private renderOneCubeFace(
    camera: THREE.CubeCamera,
    scene: THREE.Scene,
    faceRt: RT,
    faceCam: THREE.PerspectiveCamera,
    size: number,
    face: number,
    clearColor: THREE.Color,
    clearAlpha: number,
    shadowOn: boolean,
  ): number {
    const cf =
      camera.coordinateSystem === THREE.WebGPUCoordinateSystem && face < 2 ? 1 - face : face;
    const cc = camera.children[cf];
    let ac = faceCam;
    if (cc instanceof THREE.PerspectiveCamera) {
      cc.updateMatrixWorld();
      ac = cc;
    } else {
      const d = RK.CUBE_CAPTURE_FACE_DIRECTIONS[face] ?? RK.CUBE_CAPTURE_FACE_DIRECTIONS[0];
      faceCam.up.set(d[3], d[4], d[5]);
      faceCam.lookAt(camera.position.x + d[0], camera.position.y + d[1], camera.position.z + d[2]);
      faceCam.updateMatrixWorld();
    }
    this.submitScene(scene, ac, {
      width: size,
      height: size,
      rt: faceRt,
      clearColor,
      clearAlpha,
      toneMapping: THREE.NoToneMapping,
      exposure: 1,
      shadowOn: face === 0 && shadowOn,
      updateMatrices: face === 0,
    });
    return cf;
  }

  async initTextureAsync(texture: Tex): Promise<void> {
    if (this.disp || !this.assets) return;
    const ext = texture as Tex & {
      readonly isExternalTexture?: boolean;
      readonly sourceTexture?: GPUTexture;
    };
    if (ext.isExternalTexture !== true || ext.sourceTexture === undefined) {
      this.assets.ensureRuntimeTexture(texture);
      return;
    }
    const nativeDev = this.st.dev;
    if (!nativeDev) return;
    const gpuTex = ext.sourceTexture;
    const width = Math.max(1, gpuTex.width | 0);
    const height = Math.max(1, gpuTex.height | 0);
    const unpaddedRow = width * 4;
    const paddedRow = (unpaddedRow + 255) & ~255;
    const staging = nativeDev.createBuffer({
      size: Math.max(4, paddedRow * height),
      usage: 0x0008 | 0x0001,
    });
    try {
      const enc = nativeDev.createCommandEncoder();
      enc.copyTextureToBuffer(
        { texture: gpuTex },
        { buffer: staging, bytesPerRow: paddedRow, rowsPerImage: height },
        { width, height, depthOrArrayLayers: 1 },
      );
      nativeDev.queue.submit([enc.finish()]);
      await staging.mapAsync(1);
      const src = new Uint8Array(staging.getMappedRange());
      const out = new Uint8Array(unpaddedRow * height);
      for (let y = 0; y < height; y++) {
        out.set(src.subarray(y * paddedRow, y * paddedRow + unpaddedRow), y * unpaddedRow);
      }
      staging.unmap();
      this.assets.uploadExternalTexturePixels(
        texture,
        width,
        height,
        out,
        texture.colorSpace === 'srgb' || gpuTex.format === 'rgba8unorm-srgb',
      );
    } finally {
      staging.destroy();
    }
  }

  async captureCubeAsync(
    camera: THREE.CubeCamera,
    scene: THREE.Scene,
    clearColor: THREE.Color,
    clearAlpha: number,
    shadowOn: boolean,
    sigma = 0,
  ): Promise<void> {
    if (camera.coordinateSystem !== THREE.WebGPUCoordinateSystem) {
      camera.coordinateSystem = THREE.WebGPUCoordinateSystem;
      camera.updateCoordinateSystem();
    }
    camera.updateMatrixWorld(true);
    const c0 = camera.children[0];
    const size = Math.max(1, camera.renderTarget.width | 0) || 256;
    const near = c0 instanceof THREE.PerspectiveCamera ? c0.near : 0.1;
    const far = Math.max((c0 instanceof THREE.PerspectiveCamera ? c0.far : 100) * 1.05, near + 1);
    const faceRt = new THREE.RenderTarget(size, size, { type: THREE.HalfFloatType });
    const faceCam = new THREE.PerspectiveCamera(90, 1, near, far);
    faceCam.position.copy(camera.position);
    const stride = size * size * 4;
    const cubeU16 = new Uint16Array(size * size * 24);
    const rawFaces = new Array<Uint16Array>(6);
    const acc = [0, 0, 0, 0, 0, 0, 0, 0];
    try {
      for (let face = 0; face < 6; face++) {
        const cf = this.renderOneCubeFace(
          camera,
          scene,
          faceRt,
          faceCam,
          size,
          face,
          clearColor,
          clearAlpha,
          shadowOn,
        );
        const px = (await this.readRenderTargetPixelsAsync(
          faceRt,
          0,
          0,
          size,
          size,
        )) as Uint16Array;
        rawFaces[cf] = new Uint16Array(px);
        for (let y = 0; y < size; y++) {
          const srcRow = y * size * 4;
          const dstRow = face * stride + srcRow;
          for (let x = 0; x < size; x++) {
            const si = srcRow + x * 4;
            const di = dstRow + (size - 1 - x) * 4;
            cubeU16[di] = px[si] ?? 0;
            cubeU16[di + 1] = px[si + 1] ?? 0;
            cubeU16[di + 2] = px[si + 2] ?? 0;
            cubeU16[di + 3] = px[si + 3] ?? 0;
          }
        }
        RK.accumulateCubemapFaceIrradiance(px, stride, face, acc);
      }
      const useNat = this.supportsNativeEnvPrefilter;
      const bSig = Number.isFinite(sigma) && sigma > 0 ? sigma : 0;
      if (bSig > 0 && !useNat) RK.blurCubemapRgba16f(cubeU16, size, bSig);
      this.targetPool.cubeFaces.set(camera.renderTarget, { size, faces: rawFaces });
      this.assets?.registerCapturedEnvironmentCubemap(
        camera.renderTarget.texture,
        size,
        new Uint8Array(cubeU16.buffer),
        useNat ? bSig : 0,
      );
      const irr = RK.resolveHemisphereIrradianceFromAccum(acc);
      SS.registerDirectEnvironmentIrradiance(camera.renderTarget.texture, irr.sky, irr.ground);
    } finally {
      faceRt.dispose();
    }
  }

  async captureFrame(
    scene: Obj,
    camera: Cam,
    options: CaptureFrameOptions,
    renderReadback: () => Promise<RK.KernelReadbackResult>,
  ) {
    const ab = new AbortController();
    this.capAb = ab;
    const signal = options.signal ? AbortSignal.any([ab.signal, options.signal]) : ab.signal;
    const rec = this.rec;
    const pend = rec?.captureFrame({ ...options, signal });
    try {
      if (rec) (await rec.frameBoundary()).unwrap();
      if (this.disp)
        throw new ThreeCompatibilityError(
          'renderer-disposed',
          'WebGPURenderer',
          'Create a new renderer.',
        );
      signal.throwIfAborted();
      const rb = await renderReadback();
      if (rec) (await rec.frameBoundary()).unwrap();
      const receipt =
        this.rcp ??
        ({
          frameId: this.framesSubmitted,
          deviceGeneration: 1,
          presentation: 'ready',
          completed: Promise.resolve({ ok: true as const, value: undefined }),
        } as unknown as FrameReceipt);
      const tape = pend
        ? (await pend).unwrap()
        : ({ tape: new Uint8Array(0), digest: '', bytes: 0, chunks: 0 } as unknown as EncodedTape);
      const sources = [
        {
          uuid: camera.uuid,
          name: camera.name,
          type: camera.type,
          entityKey: `three:camera:${camera.id}`,
        },
      ];
      scene.traverseVisible((o) => {
        const r = o as unknown as Record<string, boolean>;
        if (r.isMesh || r.isLine || r.isPoints || r.isSprite || r.isLight) {
          sources.push({ uuid: o.uuid, name: o.name, type: o.type, entityKey: `three:${o.id}` });
        }
      });
      return { tape, receipt, sources, observation: mkObs(receipt.frameId, rb) };
    } finally {
      ab.abort();
      await pend;
      if (this.capAb === ab) this.capAb = undefined;
    }
  }

  clear(
    w: number,
    h: number,
    clearColor: THREE.Color,
    clearAlpha: number,
    color: boolean,
    depth: boolean,
    renderTarget: RT | null,
  ): void {
    const sr = this.st.sr as SR;
    const k = this.st.kernel as KT;
    const rtE = renderTarget
      ? this.targetPool.ensure(renderTarget, k.assets as KA, sr, this.assets)
      : undefined;
    const cts: RK.TextureOrTempId[] = rtE
      ? [...rtE.tids]
      : this.st.owning && !this.st.headless
        ? [RK.SURFACE_SWAPCHAIN_TARGET]
        : [];
    RK.executeKernelTargetClear(
      sr,
      k,
      cts,
      rtE?.depthId,
      rtE ? rtE.w : w,
      rtE ? rtE.h : h,
      [clearColor.r, clearColor.g, clearColor.b, clearAlpha],
      color,
      depth,
      rtE !== undefined,
    );
  }

  compileScene(
    scene: Obj,
    cam: Cam,
    w: number,
    h: number,
    targetScene: THREE.Scene | null = null,
  ): boolean {
    if (!this.st.sr) return false;
    const isOff = (this.host?.getRenderTarget() ?? null) !== null;
    const hostF = !isOff && Boolean(this.st.ct || this.params?.forgeax?.presentCanvas);
    const preserveOpaqueAlpha = this.shouldPreserveMainOpaqueAlpha(isOff, this.st.postOn, hostF);
    this.assets.prewarmPersistedSurfaceShaders(preserveOpaqueAlpha);
    if (
      (targetScene !== null && scene !== targetScene) ||
      !(scene instanceof THREE.Scene) ||
      (this.st.retScene !== undefined && scene !== this.st.retScene)
    ) {
      const envScene = targetScene ?? (scene instanceof THREE.Scene ? scene : null);
      this.sceneSync.warmSubtreeAssets(scene, {
        prestageGpuAssets: true,
        preserveOpaqueAlpha,
        sceneEnvironmentIntensity: envScene?.environmentIntensity ?? 1,
        skipMatrixUpdate: true,
      });
      return false;
    }
    this.st.retScene = scene;
    this.sceneSync.syncScene(scene, {
      shadowMapEnabled: false,
      updateMatrices: true,
      cameraMatrixWorld: cam.matrixWorld.elements,
      viewportWidth: w,
      viewportHeight: h,
      preserveOpaqueAlpha,
    });
    return true;
  }

  async waitForGPU(): Promise<void> {
    if (!this.st.sr || !this.st.kernel) return;
    unw(this.st.sr.flush());
    await (this.st.kernel as { waitForIdle?: () => Promise<void> }).waitForIdle?.();
    await this.st.dev?.queue.onSubmittedWorkDone?.();
  }
  waitForPendingShaders = async () => {
    await (
      this.st.kernel as { waitForPendingShaders?: () => Promise<void> } | undefined
    )?.waitForPendingShaders?.();
  };
  trimResourcePools(): void {
    if (this.st.sr) unw(this.st.sr.trimPoolTextures());
    else this.releaseRetainedViews();
  }
  private releaseRetainedViews(): void {
    this.sceneSync?.clearRetainedScene();
    this.st.auxSync?.clearRetainedScene();
    this.assets?.trimUnusedShaderPrograms();
    this.st.auxAb?.trimUnusedShaderPrograms();
    for (const rt of this.isoTargets.values()) rt.dispose();
    this.isoTargets.clear();
  }
  registerFeature = (f: KFeat) => {
    unw((this.st.sr as SR).registerFeature(f));
    this.extFeatures.set(f.name, f);
  };
  unregisterFeature = (name: string) => {
    this.extFeatures.delete(name);
    return (this.st.sr as SR).unregisterFeature(name);
  };
  hasFeature = (name: string) =>
    this.st.feats.has(name) ||
    ((name === 'float32-filterable' || name === 'float32-blendable') &&
      this.nativeBackendName !== undefined &&
      this.nativeBackendName !== 'Gl');
  memoryStats = () =>
    RK.computeKernelMemoryStats(this.disp, this.st.sr, this.targetPool.entries.size);
  lastFrameCounts() {
    const resolved = RK.resolveKernelAsyncFrameCounts(
      this.st.kernel,
      this.st.queuedFrameId !== undefined,
      this.st.queuedFrameId ?? -1,
      this.st.asyncCachedFid,
      this.st.counts,
      this.st.asyncCounts,
    );
    this.st.asyncCachedFid = resolved.updatedCachedFrameId;
    this.st.asyncCounts = resolved.updatedAsyncCounts;
    return resolved.counts;
  }
  inspect = (): DirectKernelInspectResult => ({
    mode: 'direct-kernel',
    state: this.disp ? 'disposed' : this.st.lost ? 'device-lost' : 'ready',
    supportsScene4Bgl: (this.st.sr as SR).supportsScene4Bgl,
    renderer: (this.st.sr as SR).stats(),
    graph: (this.st.sr as SR).inspectGraph(),
    lastSync: this.st.lastSync,
    compatibility: ZERO_COMPAT,
  });

  private uncapturedErrCleanup?: (() => void) | undefined;

  dispose(): void {
    if (this.disp) return;
    this.disp = true;
    this.uncapturedErrCleanup?.();
    this.uncapturedErrCleanup = undefined;
    const ka = this.st.kernel?.assets as KA | undefined;
    this.trimResourcePools();
    if (this.st.cf && ka) ka.destroyTexture(this.st.cf.id);
    this.targetPool.disposeAll();
    this.tsl.flushCache();
    this.tsl.clearCache();
    for (const d of [
      this.st.shadowRt,
      this.st.post,
      this.st.vf,
      this.st.auxSync,
      this.st.auxAb,
      this.st.auxSrc,
      this.sceneSync,
      this.assets,
      this.st.mainSrc,
      this.pipeline,
      this.st.sr,
      this.st.owning,
      this.st.ct,
    ]) {
      d?.dispose?.();
    }
    Object.assign(this.st, { cf: undefined, sr: undefined, kernel: undefined });
  }
}
