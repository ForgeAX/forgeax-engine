import type { Plugin, TargetCapability } from '@forgeax/engine-plugin/core';
import type {
  AndroidBackendPolicy,
  FrameReceipt,
  FrameReceiptObservation,
  RendererOptions,
} from '@forgeax/engine-render';
import type * as RK from '@forgeax/engine-render-kernel';
import type { CaptureFrameOptions, EncodedTape } from '@forgeax/engine-rhi-debug';
import CanvasTarget from 'three/src/renderers/common/CanvasTarget.js';
import type Color4 from 'three/src/renderers/common/Color4.js';
import type CommonR from 'three/src/renderers/common/Renderer.js';
import type { RenderItem } from 'three/src/renderers/common/Renderer.js';
import type { WebGPURendererParameters as UpstreamParameters } from 'three/src/renderers/webgpu/WebGPURenderer.js';
import * as THREE from 'three/src/Three.Core.js';
import { invalid, ThreeCompatibilityError, unsupported } from './errors.js';
import {
  type DirectCanvasTarget,
  type DirectKernelInspectResult,
  syncCamCoord,
  ThinRendererFacade,
} from './facade/thin-renderer-facade.js';
import {
  type ContextNodeLike,
  copyAndValidateThreeVolumetricFog,
  resolveContextNodeOutput,
  resolveThreeOutputEffects,
  type ThreeOutputEffects,
  type ThreeOutputEffectsOptions,
  type ThreeVolumetricFogOptions,
} from './output-effects.js';
import {
  activeThreePostProcessing,
  disposeThreePostProcessing,
  getDirectCompatibilityLedger,
  renderThreePostProcessing,
  type ThreePostProcessing,
} from './post-processing.js';
import type { RendererCallbacks } from './renderer-events.js';
import { type StaticAuditMode, setStaticAuditMode } from './scene/static-contract.js';
import {
  captureThreeCubeCamera,
  filteredEnvironmentTexture,
  filterThreeEnvironment,
} from './webgl-environment.js';

type Obj = THREE.Object3D;
type Cam = THREE.Camera;
type RT = THREE.RenderTarget;
type Tex = THREE.Texture;
type V2 = THREE.Vector2;
type V4 = THREE.Vector4;
type KFeat = RK.KernelRenderFeature<RK.KernelStandardPipelineFrame>;
type PresentFn = (f: {
  readonly id: RK.TextureId;
  readonly width: number;
  readonly height: number;
}) => void;
type SizeFn = () => { readonly width: number; readonly height: number } | undefined;
type SortFn = ((a: RenderItem, b: RenderItem) => number) | null;

export type ThreeExecutionMode = 'direct-kernel';
export interface WebGPURendererParameters extends Omit<UpstreamParameters, 'canvas'> {
  readonly canvas?: HTMLCanvasElement | OffscreenCanvas | undefined;
  readonly forgeax?:
    | Partial<{
        readonly mode: ThreeExecutionMode | undefined;
        readonly presentCanvas: PresentFn | undefined;
        readonly createCanvasTarget: (() => DirectCanvasTarget) | undefined;
        readonly kernel: RK.RenderKernelExecutionTarget | undefined;
        readonly kernelFeatures: readonly KFeat[] | undefined;
        readonly renderPlugins: readonly Plugin[] | undefined;
        readonly targetCapabilities:
          | ReadonlySet<TargetCapability>
          | readonly TargetCapability[]
          | undefined;
        readonly prepareDisplayFrame: (() => void) | undefined;
        readonly headless: boolean | undefined;
        readonly outputFormat: GPUTextureFormat | undefined;
        readonly getSurfaceSize: SizeFn | undefined;
        readonly shadowMapSize: number | undefined;
        readonly respectForceWebGL: boolean | undefined;
        readonly rhiDebug: boolean | undefined;
        readonly androidBackendPolicy: AndroidBackendPolicy | undefined;
        readonly renderer:
          | Pick<RendererOptions, 'renderBackend' | 'androidBackendPolicy' | 'profiler'>
          | undefined;
      }>
    | undefined;
}
type ThreeFrameSource = {
  readonly uuid: string;
  readonly name: string;
  readonly type: string;
  readonly entityKey: string;
};
export type ThreeFrameCapture = {
  readonly tape: EncodedTape;
  readonly receipt: FrameReceipt;
  readonly sources: readonly ThreeFrameSource[];
  readonly observation: FrameReceiptObservation;
};
export const setThreeOutputEffects = (
  r: WebGPURenderer,
  c: Cam,
  o: ThreeOutputEffectsOptions | null,
): void => r.setFx(c, o);
export const setThreeVolumetricFog = (
  r: WebGPURenderer,
  s: THREE.Scene,
  o: readonly ThreeVolumetricFogOptions[],
): void => r.setVf(s, o);
const must = (ok: boolean, err: () => { unwrap(): never }): void => {
  if (!ok) err().unwrap();
};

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
  'powerPreference',
  'forceWebGL',
  'requiredLimits',
  'trackTimestamp',
]);

function checkParams(p: WebGPURendererParameters) {
  for (const k of Object.keys(p))
    must(
      ALLOWED_RENDERER_PARAMS.has(k) || p[k as keyof WebGPURendererParameters] === undefined,
      () => unsupported(`WebGPURenderer parameter ${k}`),
    );
  must(!p.logarithmicDepthBuffer, () =>
    unsupported('logarithmicDepthBuffer requires native logarithmic depth writers'),
  );
  const samples = p.samples || (p.antialias ? 4 : 0);
  must(samples === 0 || samples === 1 || samples === 4, () =>
    unsupported('WebGPURenderer samples outside 0/1/4'),
  );
  const out = p.outputBufferType ?? THREE.HalfFloatType;
  must(out === THREE.HalfFloatType || out === THREE.UnsignedByteType, () =>
    unsupported('WebGPURenderer outputBufferType'),
  );
  const dom =
    p.canvas !== undefined
      ? p.canvas
      : p.forgeax?.kernel !== undefined || p.forgeax?.headless === true
        ? ({ width: 300, height: 150 } as unknown as OffscreenCanvas)
        : typeof document !== 'undefined'
          ? document.createElement('canvas')
          : unsupported('WebGPURenderer requires canvas outside a browser').unwrap();
  return { samples, out: out as typeof THREE.HalfFloatType | typeof THREE.UnsignedByteType, dom };
}

export class WebGPURenderer {
  readonly directKernel = true;
  [activeThreePostProcessing]?: ThreePostProcessing | undefined = undefined;
  readonly domElement: HTMLCanvasElement | OffscreenCanvas;
  onDeviceLost: RendererCallbacks['onDeviceLost'] = (i) =>
    console.error(`THREE.WebGPURenderer: ${i.message}`, i);
  onError: RendererCallbacks['onError'] = (i) =>
    console.error(`THREE.WebGPURenderer: Uncaptured ${i.api} ${i.type}: ${i.message}`);
  autoClear = true;
  autoClearColor = true;
  autoClearDepth = true;
  autoClearStencil = true;
  sortObjects = true;
  transparent = true;
  opaque = true;
  readonly shadowMap = {
    enabled: false,
    autoUpdate: true,
    needsUpdate: false,
    transmitted: false,
    type: THREE.PCFShadowMap as THREE.ShadowMapType,
  };
  readonly coordinateSystem: THREE.CoordinateSystem = THREE.WebGPUCoordinateSystem;
  readonly isWebGPURenderer = true;
  readonly isRenderer = true;
  readonly depth: boolean;
  readonly stencil: boolean;
  readonly reversedDepthBuffer: boolean;
  readonly logarithmicDepthBuffer = false;
  readonly alpha: boolean;
  toneMapping: THREE.ToneMapping = THREE.NoToneMapping;
  toneMappingExposure = 1;
  outputColorSpace: string = THREE.SRGBColorSpace;
  contextNode: ContextNodeLike | null = null;
  readonly executionMode: ThreeExecutionMode = 'direct-kernel';
  readonly androidBackendPolicy: AndroidBackendPolicy;
  facade: ThinRendererFacade | undefined;
  readonly info = {
    autoReset: true,
    frame: 0,
    calls: 0,
    render: { frame: 0, calls: 0, frameCalls: 0, drawCalls: 0, triangles: 0, points: 0, lines: 0 },
    compute: { calls: 0, frameCalls: 0 },
    memory: { geometries: 0, textures: 0, programs: 0, renderTargets: 0, total: 0 },
    programs: [] as unknown[],
    reset(): void {
      this.render.frameCalls =
        this.render.drawCalls =
        this.render.triangles =
        this.render.points =
        this.render.lines =
        this.compute.frameCalls =
          0;
    },
  };
  readonly backend;
  readonly st;

  constructor(p: WebGPURendererParameters = {}) {
    const { samples, out, dom } = checkParams(p);
    this.domElement = dom;
    this.alpha = p.alpha ?? true;
    this.depth = p.depth ?? true;
    this.stencil = p.stencil ?? false;
    this.reversedDepthBuffer = p.reversedDepthBuffer ?? false;
    this.androidBackendPolicy =
      p.forgeax?.androidBackendPolicy ?? p.forgeax?.renderer?.androidBackendPolicy ?? 'permissive';
    this.st = {
      fx: undefined as WeakMap<Cam, ThreeOutputEffects> | undefined,
      vf: undefined as WeakMap<THREE.Scene, readonly ThreeVolumetricFogOptions[]> | undefined,
      cc: new THREE.Color(0),
      ca: this.alpha ? 0 : 1,
      tSort: null as SortFn,
      samples,
      outType: out,
      ct: new CanvasTarget(dom),
      rt: null as RT | null,
      face: 0,
      mip: 0,
      mrt: null as Parameters<CommonR['setMRT']>[0],
      roFn: null as Parameters<CommonR['setRenderObjectFunction']>[0],
      postOvr: undefined as ThreePostProcessing | undefined,
      prepFn: p.forgeax?.prepareDisplayFrame,
      preping: false,
      cubes: new WeakSet<Tex>(),
      dispP: undefined as Promise<void> | undefined,
      envPend: 0,
      envP: Promise.resolve(),
      envErr: undefined as unknown,
      envWait: [] as { op: () => Promise<void>; n: number }[],
      loop: null as ((t: number, frame?: XRFrame) => void) | null,
      raf: undefined as number | undefined,
      cSz: new THREE.Vector2(),
    };
    const host = new ThinRendererFacade(this, p);
    this.facade = host;
    for (const k of ['geometries', 'textures', 'programs', 'renderTargets', 'total'] as const)
      Object.defineProperty(this.info.memory, k, {
        enumerable: true,
        get: () => this.facade?.memoryStats()[k] ?? 0,
      });
    const self = this;
    const forceWebGlCompat =
      (p as { forceWebGL?: boolean }).forceWebGL === true && p.forgeax?.respectForceWebGL === true;
    this.backend = {
      get isWebGPUBackend() {
        return forceWebGlCompat ? false : (self.facade?.isWgpu ?? true);
      },
      get isWebGLBackend() {
        return forceWebGlCompat ? true : !(self.facade?.isWgpu ?? true);
      },
      get graphicsApi() {
        return (
          self.facade?.api ??
          (!forceWebGlCompat && (self.facade?.isWgpu ?? true) ? 'WebGPU' : 'WebGL 2')
        );
      },
      get device() {
        const l = self.facade?.gpuDeviceLimits;
        return l
          ? { limits: l, queue: { onSubmittedWorkDone: () => Promise.resolve() } }
          : undefined;
      },
      isForgeaxDirectBackend: true as const,
      has: () => false,
      get: () => undefined,
      updateBinding: () => undefined,
    };
    host.startInit();
  }

  get recorder() {
    return this.facade?.rec;
  }
  get directHost() {
    return this.facade;
  }

  setFx(c: Cam, o: ThreeOutputEffectsOptions | null): void {
    const n = o === null ? undefined : resolveThreeOutputEffects(o);
    if (!n) this.st.fx?.delete(c);
    else {
      this.st.fx ??= new WeakMap();
      this.st.fx.set(c, n);
    }
  }
  setVf(sc: THREE.Scene, o: readonly ThreeVolumetricFogOptions[]): void {
    const cp = copyAndValidateThreeVolumetricFog(o);
    if (!cp.length) this.st.vf?.delete(sc);
    else {
      this.st.vf ??= new WeakMap();
      this.st.vf.set(sc, cp);
    }
  }

  get framesSubmitted(): number {
    return this.facade?.framesSubmitted ?? 0;
  }
  trimResourcePools = (): void => {
    this.facade?.trimResourcePools();
  };
  setStaticAuditMode = (m: StaticAuditMode): void => setStaticAuditMode(m);
  async init(): Promise<this> {
    this.alive();
    await this.facade?.initP;
    this.ready();
    return this;
  }

  get samples(): number {
    return this.st.samples;
  }
  set samples(v: number) {
    this.free();
    must(v === 0 || v === 1 || v === 4, () => unsupported('WebGPURenderer samples outside 0/1/4'));
    this.st.samples = v;
  }
  get initialized(): boolean {
    return this.facade?.isReady === true;
  }
  hasInitialized = () => this.initialized;
  getOutputBufferType = () => this.st.outType;
  getColorBufferType = () => this.st.outType;
  get currentToneMapping(): THREE.ToneMapping {
    return this.st.rt !== null
      ? THREE.NoToneMapping
      : this.contextNode != null
        ? resolveContextNodeOutput(this.contextNode, this.toneMapping, this.outputColorSpace)
            .toneMapping
        : this.toneMapping;
  }
  get currentColorSpace(): string {
    return this.st.rt !== null
      ? this.st.rt.texture.colorSpace || 'srgb-linear'
      : this.contextNode != null
        ? resolveContextNodeOutput(this.contextNode, this.toneMapping, this.outputColorSpace)
            .outputColorSpace
        : this.outputColorSpace;
  }
  get isOutputTarget(): boolean {
    return this.st.rt === null;
  }
  get needsFrameBufferTarget(): boolean {
    return true;
  }
  get currentSamples(): number {
    return this.st.rt?.samples ?? this.st.samples;
  }
  getActiveCubeFace = () => this.st.face;
  getActiveMipmapLevel = () => this.st.mip;
  getCanvasTarget = () => this.st.ct;

  private clampCt(r: V4, t = this.st.ct): boolean {
    const sz = t.getSize(this.st.cSz);
    if (
      ![r.x, r.y, r.z, r.w].every(Number.isFinite) ||
      r.z <= 0 ||
      r.w <= 0 ||
      r.x <= -1 ||
      r.y <= -1 ||
      r.x >= sz.x ||
      r.y >= sz.y ||
      r.x + r.z - sz.x >= 1 ||
      r.y + r.w - sz.y >= 1
    )
      return false;
    const [cx, cy] = [Math.max(0, r.x), Math.max(0, r.y)];
    const [cz, cw] = [Math.min(r.z - (cx - r.x), sz.x - cx), Math.min(r.w - (cy - r.y), sz.y - cy)];
    if (cz <= 0 || cw <= 0) return false;
    r.set(cx, cy, cz, cw);
    return true;
  }
  private checkCt(t = this.st.ct): void {
    must(t.domElement === this.domElement, () =>
      unsupported('CanvasTarget switching to another canvas requires native surface rebinding'),
    );
    const sz = t.getSize(this.st.cSz);
    must(
      [sz.x, sz.y, t.getPixelRatio()].every((v) => Number.isFinite(v) && v > 0),
      () => invalid('CanvasTarget size/pixelRatio'),
    );
    const vp = (t as CanvasTarget & { _viewport: V4 & { minDepth?: number; maxDepth?: number } })
      ._viewport;
    must((vp.minDepth ?? 0) === 0 && (vp.maxDepth ?? 1) === 1, () =>
      unsupported('Viewport depth ranges require native per-draw depth state'),
    );
    must(this.clampCt(vp, t), () =>
      invalid('Renderer viewport: a positive rectangle within the canvas'),
    );
    if (t.getScissorTest()) {
      const sc = t.getScissor(new THREE.Vector4());
      must(this.clampCt(sc, t), () =>
        invalid('Renderer scissor: a positive rectangle within the canvas'),
      );
      t.setScissor(sc);
    }
    const dbs = t.getDrawingBufferSize(this.st.cSz);
    if (this.domElement.width !== dbs.x) this.domElement.width = dbs.x;
    if (this.domElement.height !== dbs.y) this.domElement.height = dbs.y;
  }

  setCanvasTarget = (t: CanvasTarget) => {
    this.free();
    this.checkCt(t);
    this.st.ct = t;
  };
  setSize = (w: number, h: number, s = true) => {
    this.free();
    must(w > 0 && h > 0 && Number.isFinite(w + h), () => invalid('Renderer.setSize'));
    this.st.ct.setSize(w, h, s && 'style' in this.domElement);
  };
  getViewport = (t: V4) => this.st.ct.getViewport(t);
  setViewport = (x: number | V4, y?: number, w?: number, h?: number, minD = 0, maxD = 1) => {
    this.free();
    must(minD === 0 && maxD === 1, () =>
      unsupported('Viewport depth ranges require native per-draw depth state'),
    );
    this.st.ct.setViewport(typeof x === 'number' ? new THREE.Vector4(x, y, w, h) : x);
  };
  getScissor = (t: V4) => this.st.ct.getScissor(t);
  setScissor = (x: number | V4, y?: number, w?: number, h?: number) => {
    this.free();
    const r = typeof x === 'number' ? new THREE.Vector4(x, y, w, h) : x;
    must(r.toArray().every(Number.isFinite), () => invalid('Renderer.setScissor'));
    this.st.ct.setScissor(r);
  };
  getScissorTest = () => this.st.ct.getScissorTest();
  setScissorTest = (v: boolean) => {
    this.free();
    this.st.ct.setScissorTest(v);
  };
  getSize = (t: V2) => this.st.ct.getSize(t);
  getDrawingBufferSize = (t: V2) => this.st.ct.getDrawingBufferSize(t);
  setDrawingBufferSize = (w: number, h: number, r: number) => {
    this.free();
    must(w > 0 && h > 0 && r > 0 && Number.isFinite(w + h + r), () =>
      invalid('Renderer.setDrawingBufferSize'),
    );
    this.st.ct.setDrawingBufferSize(w, h, r);
  };
  getPixelRatio = () => this.st.ct.getPixelRatio();
  setPixelRatio = (r = 1) => {
    this.free();
    must(Number.isFinite(r) && r > 0, () => invalid('Renderer.setPixelRatio'));
    this.st.ct.setPixelRatio(r);
  };
  setClearColor = (c: THREE.ColorRepresentation, a = 1) => {
    this.alive();
    this.st.cc.set(c);
    this.setClearAlpha(a);
  };
  getClearColor(t: Color4): Color4;
  getClearColor<T extends THREE.Color>(t: T): T;
  getClearColor<T extends THREE.Color>(t: T): T {
    t.copy(this.st.cc);
    if ('a' in t) t.a = this.st.ca;
    return t;
  }
  setClearAlpha = (a: number) => {
    this.alive();
    must(Number.isFinite(a) && a >= 0 && a <= 1, () => invalid('Renderer.setClearAlpha'));
    this.st.ca = a;
  };
  getClearAlpha = () => this.st.ca;
  getClearDepth = () => (this.reversedDepthBuffer ? 0 : 1);
  setClearDepth = (d: number) => {
    this.alive();
    must(d === 1, () => unsupported('Custom depth clears require native attachment clear values'));
  };
  getClearStencil = () => 0;
  setClearStencil = (s: number) => {
    this.alive();
    must(s === 0, () =>
      unsupported('Custom stencil clears require native attachment clear values'),
    );
  };

  private clearSel(color: boolean, depth: boolean, stencil: boolean, imm = false): void {
    this.free();
    if (this.st.envErr !== undefined) throw this.st.envErr;
    if (this.st.envPend > 0 && !imm) return;
    if (this.st.rt === null) this.checkCt();
    if (!(color || (this.depth && depth) || (this.stencil && stencil))) return;
    const sz = this.st.ct.getDrawingBufferSize(this.st.cSz);
    this.ready().clear(sz.x, sz.y, this.st.cc, this.st.ca, color, depth, this.st.rt);
  }
  clear(c = true, d = true, s = true): void {
    this.clearSel(c, d, s);
  }
  clearColor = () => this.clear(true, false, false);
  clearDepth = () => this.clear(false, true, false);
  clearStencil = () => this.clear(false, false, true);
  clearAsync = async (c = true, d = true, s = true) => {
    await this.init();
    this.clearSel(c, d, s, true);
  };
  clearColorAsync = () => this.clearAsync(true, false, false);
  clearDepthAsync = () => this.clearAsync(false, true, false);
  clearStencilAsync = () => this.clearAsync(false, false, true);

  protected directRenderCounts() {
    return this.facade?.isReady ? this.facade.lastFrameCounts() : undefined;
  }
  protected recordRenderCallInfo(): void {
    if (this.info.autoReset) this.info.reset();
    this.info.frame += 1;
    this.info.calls += 1;
    this.info.render.frame += 1;
    this.info.render.calls += 1;
    this.info.render.frameCalls += 1;
    const c = this.directRenderCounts();
    if (c) {
      this.info.render.drawCalls += c.calls;
      this.info.render.triangles += c.triangles;
    }
  }

  private runScene(
    scene: Obj,
    camera: Cam,
    post?: ThreePostProcessing,
    ticket?: number,
  ): RK.FrameSubmitReceipt {
    const host = this.ready();
    if (this.st.rt === null) this.checkCt();
    syncCamCoord(camera, this.coordinateSystem);
    if (scene instanceof THREE.Scene)
      Reflect.apply(scene.onBeforeRender, scene, [this, scene, camera, this.st.rt]);
    if (this.st.rt === null && this.st.prepFn && !this.st.preping && ticket === undefined) {
      this.st.preping = true;
      try {
        this.st.prepFn();
      } finally {
        this.st.preping = false;
      }
    }
    const rcp = host.submitScene(scene, camera, {
      ...(post ? { post } : {}),
      ...(ticket !== undefined ? { ticket } : {}),
    });
    if (this.st.rt === null && this.shadowMap.needsUpdate) this.shadowMap.needsUpdate = false;
    this.recordRenderCallInfo();
    if (ticket === undefined) {
      let done: Promise<{ ok: true; value: undefined } | { ok: false; error: unknown }> | undefined;
      host.rcp = {
        frameId: rcp.frameId,
        deviceGeneration: 1,
        presentation: rcp.status === 'ready' ? 'ready' : 'pending',
        get completed() {
          done ??= host.waitForGPU().then(
            () => ({ ok: true as const, value: undefined }),
            (error: unknown) => ({ ok: false as const, error }),
          );
          return done;
        },
      } as unknown as FrameReceipt;
    }
    if (scene instanceof THREE.Scene)
      Reflect.apply(scene.onAfterRender, scene, [this, scene, camera, this.st.rt]);
    return rcp;
  }

  render(scene: Obj, camera: Cam): void {
    if (this.st.envErr !== undefined) throw this.st.envErr;
    if (this.st.envPend > 0) return;
    this.free();
    const post = this.st.postOvr ?? this[activeThreePostProcessing];
    must(!post || this.st.rt === null, () =>
      unsupported('PostProcessing requires the renderer display target'),
    );
    this.runScene(scene, camera, post);
    if (this.st.envWait.length && this.st.rt === null)
      for (const w of this.st.envWait.splice(0)) this.enqEnv(w.op, w.n);
  }
  [getDirectCompatibilityLedger] = (): undefined => undefined;
  clearCompatibilityDiagnostics = (): void => {};
  [disposeThreePostProcessing] = (_p: unknown): void => {};
  [renderThreePostProcessing](scene: Obj, camera: Cam, post: ThreePostProcessing): void {
    must(this.st.rt === null, () =>
      unsupported('PostProcessing requires the renderer display target'),
    );
    const prev = this.st.postOvr;
    this.st.postOvr = post;
    try {
      this.render(scene, camera);
    } finally {
      this.st.postOvr = prev;
    }
  }

  async renderAndReadbackDirect(scene: Obj, camera: Cam): Promise<RK.KernelReadbackResult> {
    await this.init();
    const host = this.ready();
    const ticket = host.nextTicket();
    this.runScene(scene, camera, undefined, ticket);
    return host.readTicket(ticket);
  }

  registerKernelFeature = (f: KFeat) => this.ready().registerFeature(f);
  unregisterKernelFeature = (name: string) => this.ready().unregisterFeature(name);
  inspectDirectKernel = (): DirectKernelInspectResult => this.ready().inspect();
  getKernelSceneRenderer = () => this.facade?.pipelineRenderer;

  setAnimationLoop = async (cb: ((time: number, frame?: XRFrame) => void) | null) => {
    this.alive();
    if (this.st.raf !== undefined) cancelAnimationFrame(this.st.raf);
    this.st.raf = undefined;
    this.st.loop = cb;
    if (cb === null) return;
    must(typeof globalThis.requestAnimationFrame === 'function', () =>
      unsupported('setAnimationLoop requires requestAnimationFrame'),
    );
    await this.facade?.initP;
    if (!this.facade?.disp && this.st.loop === cb && this.st.raf === undefined) this.sched();
  };
  getAnimationLoop = () => this.st.loop;
  private sched(): void {
    this.st.raf = requestAnimationFrame((t) => {
      this.st.raf = undefined;
      if (this.facade?.disp || !this.st.loop) return;
      try {
        if (!this.facade?.capAb) this.st.loop(t);
      } finally {
        if (!this.facade?.disp && this.st.loop !== null && this.st.raf === undefined) this.sched();
      }
    });
  }

  inspect = () => {
    const i = this.ready().inspect();
    return {
      renderer: { ...i, frame: i.renderer.framesSubmitted },
      sourceWork: { sync: i.lastSync?.sceneRevision ?? 0 },
      sources: [] as const,
      receipt: this.facade?.rcp,
    };
  };

  captureFrame = (
    scene: Obj,
    camera: Cam,
    options: CaptureFrameOptions = {},
  ): Promise<ThreeFrameCapture> => {
    this.free();
    return this.ready().captureFrame(scene, camera, options, () =>
      this.renderAndReadbackDirect(scene, camera),
    );
  };

  dispose = (): Promise<void> => {
    if (this.st.dispP) return this.st.dispP;
    this.st.loop = null;
    if (this.st.raf !== undefined) cancelAnimationFrame(this.st.raf);
    const h = this.facade;
    if (!h) {
      this.st.ct.dispose();
      this.st.dispP = Promise.resolve();
      return this.st.dispP;
    }
    h.capAb?.abort();
    this.st.dispP = (async () => {
      await h.initP.catch(() => undefined);
      h.dispose();
      try {
        if (h.rec) (await h.rec.dispose()).unwrap();
      } finally {
        this.st.ct.dispose();
      }
    })();
    return this.st.dispP;
  };

  getContext(): GPUCanvasContext {
    const host = this.ready();
    const ctx = this.domElement.getContext('webgpu');
    return ctx !== null
      ? (ctx as GPUCanvasContext)
      : host.nativeBackendName !== undefined
        ? (null as unknown as GPUCanvasContext)
        : unsupported('Renderer.getContext requires a WebGPU canvas').unwrap();
  }
  renderAsync = async (scene: Obj, camera: Cam) => {
    const [t, f, m] = [this.st.rt, this.st.face, this.st.mip];
    await this.init();
    must(this.st.rt === t && this.st.face === f && this.st.mip === m, () =>
      invalid('RenderTarget binding changed while renderAsync was pending'),
    );
    this.runScene(scene, camera);
    await this.ready().waitForGPU();
  };
  readRenderTargetPixelsAsync = async (
    t: RT,
    x: number,
    y: number,
    w: number,
    h: number,
    ti = 0,
    face = 0,
  ) => {
    await this.init();
    this.free();
    return this.ready().readRenderTargetPixelsAsync(t, x, y, w, h, ti, face, this.st.mip);
  };
  captureCubeAsync = async (
    camera: THREE.CubeCamera,
    scene: THREE.Scene,
    options?: { readonly sigma?: number },
  ) => {
    must(camera.activeMipmapLevel === 0, () =>
      unsupported('Cube environment capture requires mip 0', camera.uuid),
    );
    const sigma = options?.sigma ?? 0;
    must(Number.isFinite(sigma) && sigma >= 0, () =>
      invalid('Cube environment capture sigma must be a finite non-negative number'),
    );
    await this.init();
    this.free();
    await this.ready().captureCubeAsync(
      camera,
      scene,
      this.st.cc,
      this.st.ca,
      this.shadowMap.enabled,
      sigma,
    );
  };
  prepareEnvironment = async (_t: Tex) => {
    await this.init();
    this.free();
  };
  initTextureAsync = async (t: Tex) => {
    await this.init();
    await this.ready().initTextureAsync(t);
  };
  initTexture = (t: Tex) => {
    this.free();
    this.ready().assets.ensureRuntimeTexture(t);
  };
  hasFeature = (name: string) => this.facade?.hasFeature(name) ?? false;
  hasInitializedFeature = (name: string) => this.hasFeature(name);
  hasFeatureAsync = async (name: string) => {
    await this.init();
    return this.hasFeature(name);
  };

  protected enqEnv(op: () => Promise<void>, n = 0): void {
    this.st.envPend++;
    this.st.envP = this.st.envP
      .then(() => (this.st.envErr === undefined && !this.facade?.disp ? op() : undefined))
      .catch((e: unknown) => {
        if (this.facade?.disp) return;
        if (e instanceof ThreeCompatibilityError && e.code === 'renderer-not-ready' && n < 240)
          this.st.envWait.push({ op, n: n + 1 });
        else this.st.envErr ??= e;
      })
      .finally(() => {
        this.st.envPend--;
      });
  }
  [captureThreeCubeCamera](c: THREE.CubeCamera, s: THREE.Scene, sigma = 0): void {
    this.st.cubes.add(c.renderTarget.texture);
    this.enqEnv(() => this.captureCubeAsync(c, s, { sigma }));
  }
  [filterThreeEnvironment](t: Tex): Tex {
    must(t instanceof THREE.CubeTexture && t.isRenderTargetTexture === true, () =>
      unsupported(
        'PMREMGenerator.fromCubemap requires the texture of a cube render target',
        t.uuid,
      ),
    );
    if (!this.st.cubes.has(t)) this.enqEnv(() => this.prepareEnvironment(t));
    return filteredEnvironmentTexture(t);
  }

  async waitForGPU(): Promise<void> {
    await this.st.envP;
    if (this.st.envErr !== undefined) throw this.st.envErr;
    await this.ready().waitForGPU();
  }
  compile(s: Obj, c: Cam, ts: THREE.Scene | null = null): void {
    this.free();
    const sz = this.st.ct.getDrawingBufferSize(this.st.cSz);
    this.facade?.compileScene(s, c, sz.x, sz.y, ts);
  }
  async compileAsync(s: Obj, c: Cam, ts: THREE.Scene | null = null): Promise<void> {
    this.free();
    await this.init();
    const h = this.ready();
    const sz = this.st.ct.getDrawingBufferSize(this.st.cSz);
    if (h.compileScene(s, c, sz.x, sz.y, ts)) await h.waitForGPU();
    else await h.waitForPendingShaders();
  }
  compute = (nodes: unknown, _d: number | readonly number[] | null = null) => {
    this.free();
    this.ready();
    const n = Array.isArray(nodes) ? nodes.length : nodes == null ? 0 : 1;
    this.info.compute.calls += n;
    this.info.compute.frameCalls += n;
  };
  computeAsync = async (nodes: unknown, d: number | readonly number[] | null = null) => {
    this.free();
    await this.init();
    this.compute(nodes, d);
  };
  getArrayBufferAsync = async (
    a: { readonly array?: ArrayBufferView } | null | undefined,
    _t: unknown = null,
    off = 0,
    cnt = -1,
  ): Promise<ArrayBuffer> => {
    this.free();
    await this.init();
    const v = a?.array;
    if (!v) return new ArrayBuffer(0);
    const s = Math.max(0, Math.min(off, v.byteLength));
    const e = cnt < 0 ? v.byteLength : Math.max(s, Math.min(s + cnt, v.byteLength));
    return new Uint8Array(v.buffer, v.byteOffset + s, e - s).slice().buffer;
  };
  hasCompatibility = (n: string) => {
    this.ready();
    return n === 'texture-compare';
  };
  hasUploadedTexture = (t?: Tex | null) => this.facade?.assets?.hasUploadedTexture(t) ?? false;
  hasUploadedGeometry = (g?: THREE.BufferGeometry | null) =>
    this.facade?.assets?.hasUploadedGeometry(g) ?? false;
  setOpaqueSort = (_m: SortFn) => this.free();
  setTransparentSort = (m: SortFn) => {
    this.free();
    this.st.tSort = m;
  };
  resetState = () => {
    this.ready();
  };
  getMaxAnisotropy = () => {
    this.ready();
    return 16;
  };
  getMRT = () => this.st.mrt;
  setMRT = (v: Parameters<CommonR['setMRT']>[0]): this => {
    this.st.mrt = v;
    return this;
  };
  getRenderObjectFunction = () => this.st.roFn;
  setRenderObjectFunction = (v: Parameters<CommonR['setRenderObjectFunction']>[0]) => {
    this.st.roFn = v;
  };
  setRenderTarget(target: RT | null, face = 0, mip = 0): void {
    this.free();
    if (this.st.envErr !== undefined) throw this.st.envErr;
    if (this.st.envPend > 0) return;
    must(
      Number.isInteger(face) && face >= 0 && face <= 5 && Number.isSafeInteger(mip) && mip >= 0,
      () => invalid('Renderer.setRenderTarget face/mip selectors'),
    );
    const fltMs =
      target !== null &&
      (target.samples ?? 0) > 1 &&
      (target.textures.length > 0 ? target.textures : [target.texture]).some(
        (t) => t.type === THREE.FloatType,
      );
    must(!fltMs, () => unsupported('FloatType render targets cannot be multisampled in WebGPU'));
    this.st.rt = target;
    this.st.face = face;
    this.st.mip = mip;
  }
  getRenderTarget = () => this.st.rt;

  private alive(): void {
    if (!this.facade || this.facade.disp)
      throw new ThreeCompatibilityError(
        'renderer-disposed',
        'WebGPURenderer',
        'Create a new renderer.',
      );
  }
  private free(): void {
    this.alive();
    if (this.facade?.capAb)
      throw new ThreeCompatibilityError(
        'renderer-capture-busy',
        'WebGPURenderer',
        'Await the current capture before rendering or capturing again.',
      );
  }
  protected ready(): ThinRendererFacade {
    this.alive();
    if (!this.facade?.isReady)
      throw new ThreeCompatibilityError(
        'renderer-not-ready',
        'WebGPURenderer(direct-kernel)',
        'Await renderer.init() before rendering.',
      );
    return this.facade;
  }
}
