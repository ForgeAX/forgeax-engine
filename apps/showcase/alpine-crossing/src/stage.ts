import {
  createRenderer,
  defaultAssetDecoderContributions,
  installAssetDecoderContributions,
} from '@forgeax/engine';
import { AssetRegistry } from '@forgeax/engine/assets-runtime';
import { World } from '@forgeax/engine/ecs';
import {
  DEFAULT_STANDARD_PROFILE,
  type RenderProfile,
  type ViewportOutputMode,
} from '@forgeax/engine/render';
import { validateSceneGeometryInventory } from '@forgeax/engine/render-kernel';
import { attachGpuDeviceRecorder, type RecorderAttachment } from '@forgeax/engine/rhi-debug';
import { propagateTransforms } from '@forgeax/engine/scene';
import type { FreeCameraPose } from './drive';
import { type AlpineQualityPreset, computeShowcaseExclRockSummary, scene } from './scene';
import { createAlpineS02StreamingHarness } from './s02-streaming';
import {
  createAlpineS04MultimaterialHarness,
  isS04MultimaterialRequested,
} from './s04-multimaterial';
import { createAlpineS05FullSceneHarness } from './s05-fullscene';

declare const ALPINE_SSR_BUILD: import('@forgeax/engine/render').SsrAdmissionIdentity;

function checked<T>(
  r: { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown },
): T {
  if (!r.ok) throw r.error;
  return r.value;
}

export type Display = Extract<
  ViewportOutputMode,
  | 'lit'
  | 'visibility-triangles'
  | 'cluster-lod-levels'
  | 'cluster-lod-clusters'
  | 'geometry-routing'
  | 'visibility-material-bins'
>;

export type Options = {
  t: number;
  enabled: boolean;
  vb: boolean;
  px: number;
  display: Display;
  qualityPreset?: AlpineQualityPreset | undefined;
  freePose?: FreeCameraPose | undefined;
  outputCapacityOverride?: number | undefined;
  allowVbFallback?: boolean | undefined;
};

export type BenchMiddleFrameFault =
  | 'overflow-fallback'
  | 'unready-presentation'
  | 'vb-path-flip'
  | 'quality-aa-flip';

export interface BenchFrameAuditRecord {
  readonly seq: number;
  readonly frameId: number;
  readonly sampleTime: number;
  readonly presentation: string;
  readonly deviceGeneration: number;
  readonly graphGeneration: number;
  readonly width: number;
  readonly height: number;
  readonly activeVb: boolean;
  readonly activeClusterLod: boolean;
  readonly temporalMode: string;
  readonly ssrStatus: string;
  readonly overflowFallbacks: number;
  readonly completedOk: boolean;
}

const ASSET_BUDGET_BYTES = 1024 * 1024 * 1024;

const profile = (
  { enabled, vb, px }: Pick<Options, 'enabled' | 'vb' | 'px'>,
  outputCapacityOverride?: number,
): RenderProfile => ({
  ...DEFAULT_STANDARD_PROFILE,
  renderPath: 'deferred',
  gbufferFormat: 'default',
  visibilityBuffer: vb,
  clusterLod: enabled
    ? {
        enabled: true,
        targetPixelsPerEdge: px,
        maxShadowInstances: 512,
        reuseShadowCuts: true,
        ...(outputCapacityOverride !== undefined ? { outputCapacityOverride } : {}),
      }
    : false,
});

function resolveEffectivePreset(state: Options): AlpineQualityPreset {
  // The visibility raster path cannot supply temporal attachments. Preserve the
  // requested lit preset so returning from a diagnostic view restores it.
  if (state.display === 'visibility-triangles') return 'matched-fxaa';
  if (state.qualityPreset !== undefined) return state.qualityPreset;
  return !state.vb && state.display === 'lit' ? 'high-taa-ssr' : 'matched-fxaa';
}

function decodeDisplayObservation(target: {
  readonly bytes: Uint8Array;
  readonly metadata: {
    readonly width: number;
    readonly height: number;
    readonly bytesPerRow: number;
    readonly format: string;
  };
}): ImageData {
  const { width, height, bytesPerRow, format } = target.metadata;
  const pixels = new Uint8ClampedArray(width * height * 4);
  for (let row = 0; row < height; row++) {
    pixels.set(
      target.bytes.subarray(row * bytesPerRow, row * bytesPerRow + width * 4),
      row * width * 4,
    );
  }
  if (format.startsWith('bgra')) {
    for (let i = 0; i < pixels.length; i += 4) {
      const r = pixels[i] ?? 0;
      pixels[i] = pixels[i + 2] ?? 0;
      pixels[i + 2] = r;
    }
  }
  return new ImageData(pixels, width, height);
}

export async function createStage(
  canvas: HTMLCanvasElement | OffscreenCanvas,
  initial: Options,
  progress: (label: string, n: number) => void,
  record: boolean,
) {
  const executionThread: 'main' | 'worker' = typeof document === 'undefined' ? 'worker' : 'main';
  let recorder: RecorderAttachment | undefined;
  let activeGpuDevice: GPUDevice | undefined;
  let onGpuDeviceChanged: ((device: GPUDevice) => void) | undefined;
  const errors: string[] = [];
  const measure = new URLSearchParams(location.search).has('timings');
  let timing: unknown;
  const surface = record ? canvas.getContext('webgpu') : null;
  const renderer = (
    await createRenderer(canvas, {
      renderBackend: 'webgpu',
      ssrIdentity: ALPINE_SSR_BUILD,
      standardProfile: profile(initial),
      ...(measure
        ? { gpuPassTiming: { maxPassesPerFrame: 192, retentionFrames: 6, maxFramesInFlight: 3 } }
        : {}),
      assetBudgetBytes: ASSET_BUDGET_BYTES,
      gpuDeviceObserver: {
        async deviceCreated(device: GPUDevice) {
          activeGpuDevice = device;
          onGpuDeviceChanged?.(device);
          if (record) {
            recorder = (await attachGpuDeviceRecorder(device, surface ? { surface } : {})).unwrap();
          }
        },
        frameSubmitted() {
          if (record) void recorder?.frameBoundary();
        },
      },
    })
  ).unwrap();
  renderer.subscribe((event) => {
    if (event.kind === 'error') {
      console.error('renderer', JSON.stringify(event.error).slice(0, 640));
      errors.push(event.error.code);
    }
  });
  const assets = new AssetRegistry();
  installAssetDecoderContributions(assets, defaultAssetDecoderContributions);
  const world = new World({ assets });
  const { move, content, expectedObjectKeys, expectedMaterialSlots, s02Bridge, s05Binding } =
    await scene(world, assets, canvas.width / canvas.height, progress);
  progress('Pipeline', 0.85);
  move(initial.t, canvas.width / canvas.height, resolveEffectivePreset(initial), initial.freePose);
  const source = checked(renderer.attach(world));
  const s02Streaming = createAlpineS02StreamingHarness({
    controller: renderer.clusterLodStreaming,
    binding: s02Bridge,
    world,
    assets,
    expectedObjectKeys,
    expectedMaterialSlots,
  });
  const s04Multimaterial = createAlpineS04MultimaterialHarness({
    world,
    assets,
    expectedObjectKeys,
    expectedMaterialSlots,
  });
  if (isS04MultimaterialRequested()) {
    await s04Multimaterial.install();
    initial.freePose = s04Multimaterial.getCameraPose();
    move(
      initial.t,
      canvas.width / canvas.height,
      resolveEffectivePreset(initial),
      initial.freePose,
    );
  }
  let last: Options = { ...initial, display: 'lit' };
  let frameId = 0;
  let pending: Promise<void> | undefined;
  const s05FullScene = createAlpineS05FullSceneHarness({
    controller: renderer.clusterLodStreaming,
    binding: s05Binding,
    world,
    expectedObjectKeys,
    getViewportSize: () => ({ width: canvas.width, height: canvas.height }),
    getCurrentOptions: () => last,
    getCurrentFrameId: () => frameId,
    renderFrame: async () => {
      await render(last);
    },
    setTourTime: async (t: number) => {
      await render({ ...last, t, freePose: undefined });
    },
    captureInventory: async () => {
      const cap = await inventory({ readbackPixels: true });
      return { frameId: cap.frameId, inventory: cap.inventory };
    },
  });
  s05FullScene?.bindGpuDevice(activeGpuDevice);
  onGpuDeviceChanged = (dev) => s05FullScene?.bindGpuDevice(dev);

  async function drain() {
    if (pending) {
      await pending;
      pending = undefined;
    }
    if (errors.length) throw Error(errors[0]);
  }

  function syncRendererMode(state: Options) {
    if (!renderer.setViewportOutput) throw Error('No viewport switch available');
    if (
      last.enabled !== state.enabled ||
      last.vb !== state.vb ||
      last.px !== state.px ||
      last.outputCapacityOverride !== state.outputCapacityOverride
    ) {
      if (last.display !== 'lit') checked(renderer.setViewportOutput('lit'));
      checked(renderer.setProfile(profile(state, state.outputCapacityOverride)));
      last.display = 'lit';
    }
    if (last.display !== state.display) {
      const effective = checked(renderer.setViewportOutput(state.display));
      if (effective.effectiveMode !== state.display) {
        throw Error(`Unavailable viewport ${JSON.stringify(effective)}`);
      }
    }
  }

  function queueAsyncCompletion(
    receipt: {
      readonly frameId: number;
      readonly completed: Promise<{
        readonly ok: boolean;
        readonly error?: { readonly code: string };
      }>;
    },
    sampleTime: number,
    completed: (id: number, t: number) => void,
  ): Promise<void> | undefined {
    const prior = pending;
    pending = receipt.completed
      .then((result) => {
        if (!result.ok) {
          errors.push(result.error?.code ?? 'frame-failed');
          return;
        }
        frameId = receipt.frameId;
        completed(frameId, sampleTime);
      })
      .catch((err) => {
        errors.push(String(err));
      });
    return prior;
  }

  async function readObservedDisplay(
    receipt: Parameters<typeof renderer.observe>[0],
  ): Promise<ImageData> {
    const frame = checked(await renderer.observe(receipt, { include: ['final-display'] }));
    const target = frame.observations?.find((o) => o.domain === 'final-display');
    if (!target) throw Error('Missing final frame');
    return decodeDisplayObservation(target);
  }

  async function recordFrameTiming(
    receipt: Parameters<typeof renderer.observe>[0],
    begin: number,
    submit: number,
  ) {
    const end = performance.now();
    const obs = checked(await renderer.observe(receipt, { include: ['timings'] }));
    timing = {
      frameId: receipt.frameId,
      drawMs: submit - begin,
      completionMs: end - begin,
      gpu: obs.timings,
    };
  }

  async function executeSingleDrawAttempt(
    state: Options,
    image: boolean,
    completed?: (id: number, t: number) => void,
  ): Promise<{ readonly ready: boolean; readonly image?: ImageData | undefined }> {
    if (image) {
      if (!renderer.requestObservation) throw Error('Final frame observation unavailable');
      checked(renderer.requestObservation(['final-display']));
    }
    const timed = measure && !completed && !image;
    const begin = timed ? performance.now() : 0;
    const receipt = checked(renderer.draw({ source, sampleTimeSeconds: state.t }));
    const submit = timed ? performance.now() : 0;
    if (receipt.preparationCompleted && receipt.presentation !== 'ready') {
      checked(await receipt.preparationCompleted);
    }
    if (completed && receipt.presentation === 'ready') {
      const prior = queueAsyncCompletion(receipt, state.t, completed);
      if (prior) await prior;
      return { ready: true };
    }
    checked(await receipt.completed);
    if (timed) await recordFrameTiming(receipt, begin, submit);
    if (errors.length > 0) throw Error(errors[0]);
    if (receipt.presentation === 'ready') {
      frameId = receipt.frameId;
      return { ready: true, ...(image ? { image: await readObservedDisplay(receipt) } : {}) };
    }
    if (image && receipt.observationDomains?.length) {
      checked(await renderer.observe(receipt, { include: receipt.observationDomains }));
    }
    return { ready: false };
  }

  let refineStill = false;
  async function render(
    state: Options,
    image = false,
    completed?: (id: number, t: number) => void,
  ) {
    if (!completed) await drain();
    if (errors.length) throw Error(errors[0]);
    syncRendererMode(state);
    move(state.t, canvas.width / canvas.height, resolveEffectivePreset(state), state.freePose);
    last = { ...state };
    world.update(1 / 60).unwrap();
    propagateTransforms(world).unwrap();
    refineStill = false;
    if (s05FullScene?.isAutoStepOnRender() && state.enabled) {
      if (completed !== undefined) {
        s05FullScene.stepCurrentViewNonBlocking();
      } else {
        // A paused camera needs another presentation when its downloads finish.
        // The first draw admits the roots, so it cannot request their pages yet.
        const step = await s05FullScene.stepCurrentView();
        refineStill =
          !!step &&
          (frameId === 0 ||
            step.startedFetchesThisStep > 0 ||
            step.queuedOrInFlightRequests > 0 ||
            step.evictedPagesThisStep > 0 ||
            s05FullScene.needsAnotherFrame());
      }
    }
    const deadline = performance.now() + 90000;
    for (let attempt = 0; attempt < 128; attempt++) {
      const out = await executeSingleDrawAttempt(state, image, completed);
      if (out.ready) return out.image;
      if (performance.now() > deadline) break;
    }
    throw Error('Timed out waiting for the renderer');
  }

  function summary() {
    const { capabilities, clusterLod, visibilityBuffer, ssr, temporal } = renderer.inspect({
      fields: ['capabilities', 'clusterLod', 'visibilityBuffer', 'ssr', 'temporal'],
    });
    return {
      frameId,
      executionThread,
      width: canvas.width,
      height: canvas.height,
      streaming: s05FullScene !== undefined && !s05FullScene.isFullRefMode(),
      refineStill,
      backend: capabilities?.backendKind,
      buildId: `${ALPINE_SSR_BUILD.sourceHead}:${ALPINE_SSR_BUILD.buildSha256.slice(0, 12)}`,
      content,
      settings: {
        ...last,
        effectiveQualityPreset: resolveEffectivePreset(last),
      },
      viewport: renderer.getViewportOutput?.(),
      clusterLod,
      visibilityBuffer,
      ssr,
      temporal,
      timing,
      errors,
    };
  }

  async function submitReadyRoutingObservationReceipt() {
    if (!renderer.requestObservation) throw Error('Geometry routing observation unavailable');
    for (let attempt = 0; attempt < 32; attempt++) {
      checked(renderer.requestObservation(['geometry-routing']));
      const receipt = checked(renderer.draw({ source, sampleTimeSeconds: last.t }));
      if (receipt.preparationCompleted && receipt.presentation !== 'ready') {
        checked(await receipt.preparationCompleted);
      }
      checked(await receipt.completed);
      if (receipt.presentation === 'ready') {
        frameId = receipt.frameId;
        checked(await renderer.observe(receipt, { include: ['geometry-routing'] }));
        return {
          frameId: receipt.frameId,
          deviceGeneration: receipt.deviceGeneration,
          graphGeneration: receipt.graphGeneration,
        };
      }
      if (receipt.observationDomains?.length) {
        checked(await renderer.observe(receipt, { include: receipt.observationDomains }));
      }
    }
    throw Error('Timed out waiting for ready geometry-routing frame');
  }

  async function inventory(opts?: {
    readonly readbackPixels?: boolean;
    readonly maxFrontSurfaceOverdrawPixels?: number;
    readonly receipt?: {
      readonly frameId: number;
      readonly deviceGeneration: number;
      readonly graphGeneration?: number;
    };
  }) {
    await drain();
    const readbackPixels = opts?.readbackPixels !== false && opts?.receipt === undefined;
    const observedReceipt = readbackPixels
      ? await submitReadyRoutingObservationReceipt()
      : opts?.receipt;
    const inspected = renderer.inspect({
      fields: ['geometryInventory', 'clusterLod', 'visibilityBuffer', 'ssr', 'temporal'],
      ...(observedReceipt !== undefined ? { receipt: observedReceipt } : {}),
    });
    const report = inspected.geometryInventory;
    if (!report) throw Error('Geometry inventory unavailable');
    const validation = validateSceneGeometryInventory(report, {
      expectedObjectKeys,
      expectedMaterialSlotsByObjectKey: expectedMaterialSlots,
      requireVisiblePixels: readbackPixels,
      requireMatchedReceipt: opts?.receipt !== undefined || readbackPixels,
      ...(opts?.maxFrontSurfaceOverdrawPixels !== undefined
        ? { maxFrontSurfaceOverdrawPixels: opts.maxFrontSurfaceOverdrawPixels }
        : {}),
    });
    return {
      frameId: report.receiptIdentity?.frameId ?? frameId,
      receiptIdentity: report.receiptIdentity,
      settings: {
        ...last,
        effectiveQualityPreset: resolveEffectivePreset(last),
      },
      viewport: renderer.getViewportOutput?.(),
      inventory: report,
      showcaseExclRock: computeShowcaseExclRockSummary(report),
      validation,
    };
  }

  async function primeReadyPipelineForBench(sampleTime: number) {
    for (let attempt = 0; attempt < 32; attempt++) {
      const receipt = checked(renderer.draw({ source, sampleTimeSeconds: sampleTime }));
      if (receipt.preparationCompleted && receipt.presentation !== 'ready') {
        checked(await receipt.preparationCompleted);
      }
      checked(await receipt.completed);
      if (receipt.presentation === 'ready') {
        frameId = receipt.frameId;
        return receipt;
      }
    }
    throw Error('Timed out priming ready pipeline before benchmark window');
  }

  function applyBenchFrameFaultIfNeeded(
    fault: BenchMiddleFrameFault | undefined,
    isFaultFrame: boolean,
    wasFaulted: boolean,
    benchState: Options,
    preset: AlpineQualityPreset,
    frameT: number,
  ): boolean {
    if (!fault) return false;
    if (isFaultFrame) {
      if (fault === 'overflow-fallback') {
        checked(renderer.setProfile(profile(benchState, 12)));
      } else if (fault === 'vb-path-flip') {
        checked(renderer.setProfile(profile({ ...benchState, vb: !benchState.vb })));
      } else if (fault === 'quality-aa-flip') {
        const flipped: AlpineQualityPreset =
          preset === 'matched-fxaa' ? 'high-taa-ssr' : 'matched-fxaa';
        move(frameT, canvas.width / canvas.height, flipped, undefined);
        world.update(1 / 60).unwrap();
        propagateTransforms(world).unwrap();
      }
      return true;
    }
    if (wasFaulted) {
      if (fault === 'overflow-fallback' || fault === 'vb-path-flip') {
        checked(renderer.setProfile(profile(benchState)));
      } else if (fault === 'quality-aa-flip') {
        move(frameT, canvas.width / canvas.height, preset, undefined);
        world.update(1 / 60).unwrap();
        propagateTransforms(world).unwrap();
      }
    }
    return false;
  }

  type BenchWindowConfig = {
    readonly t: number;
    readonly vb: boolean;
    readonly px: number;
    readonly enabled: boolean;
    readonly warmup: number;
    readonly frames: number;
    readonly maxInFlight?: number;
    readonly qualityPreset?: AlpineQualityPreset;
    readonly trajectory?: { readonly startT: number; readonly endT: number };
    readonly injectMiddleFrameFault?: BenchMiddleFrameFault;
    /** Controls streaming during the benchmark window: `'live-streaming'` drives real demand/fetch/publish every frame (default when S05 streaming is active); `'frozen-resident'` holds the resident control arm constant. */
    readonly streamingControl?: 'live-streaming' | 'frozen-resident';
    /** When true with `'live-streaming'`, awaits synchronous GPU readback each frame to measure readback stall explicitly; defaults to false (non-blocking async GPU feedback). */
    readonly streamingSyncReadback?: boolean;
  };

  interface BenchBaselineExpectations {
    readonly startW: number;
    readonly startH: number;
    readonly expectedDeviceGen: number;
    readonly expectedGraphGen: number;
    readonly expectedTemporalMode: string;
    readonly expectedSsrStatus: string;
    readonly expectedVb: boolean;
    readonly expectedEnabled: boolean;
  }

  interface BenchViolationCounters {
    resizeCount: number;
    unreadyPresentationFrames: number;
    failedCompletionFrames: number;
    pathMismatchFrames: number;
    qualityMismatchFrames: number;
    graphOrDeviceMismatchFrames: number;
    unexpectedFallbacks: number;
  }

  function resolveBenchFrameTime(cfg: BenchWindowConfig, mSeq: number): number {
    if (cfg.trajectory === undefined) return cfg.t;
    const span = cfg.trajectory.endT - cfg.trajectory.startT;
    return cfg.trajectory.startT + (span * Math.max(0, mSeq)) / Math.max(1, cfg.frames - 1);
  }

  function auditSingleMeasuredBenchFrame(
    mSeq: number,
    frameT: number,
    curW: number,
    curH: number,
    effectivePresentation: string,
    receipt: {
      readonly frameId: number;
      readonly deviceGeneration: number;
      readonly graphGeneration?: number;
    },
    exp: BenchBaselineExpectations,
    counters: BenchViolationCounters,
  ): BenchFrameAuditRecord {
    const snap = renderer.inspect({
      fields: ['clusterLod', 'visibilityBuffer', 'temporal', 'ssr'],
    });
    const mainCl = snap.clusterLod?.views.find((v) => !v.isShadow);
    const activeVb = Boolean(snap.visibilityBuffer?.active);
    const activeCl = Boolean(snap.clusterLod?.active);
    const tMode = snap.temporal?.mode ?? 'unknown';
    const sStatus = snap.ssr?.status ?? 'unknown';
    const fbCount = Number(mainCl?.overflowFallbacks ?? 0);
    const gGen = receipt.graphGeneration ?? 0;

    if (effectivePresentation !== 'ready') counters.unreadyPresentationFrames += 1;
    if (activeVb !== exp.expectedVb || activeCl !== exp.expectedEnabled) {
      counters.pathMismatchFrames += 1;
    }
    if (tMode !== exp.expectedTemporalMode || sStatus !== exp.expectedSsrStatus) {
      counters.qualityMismatchFrames += 1;
    }
    if (receipt.deviceGeneration !== exp.expectedDeviceGen || gGen !== exp.expectedGraphGen) {
      counters.graphOrDeviceMismatchFrames += 1;
    }
    counters.unexpectedFallbacks += fbCount;

    return {
      seq: mSeq,
      frameId: receipt.frameId,
      sampleTime: Number(frameT.toFixed(4)),
      presentation: effectivePresentation,
      deviceGeneration: receipt.deviceGeneration,
      graphGeneration: gGen,
      width: curW,
      height: curH,
      activeVb,
      activeClusterLod: activeCl,
      temporalMode: tMode,
      ssrStatus: sStatus,
      overflowFallbacks: fbCount,
      completedOk: true,
    };
  }

  function createBenchHeapTracker() {
    const perfMem = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
    const heapBefore = perfMem ? perfMem.usedJSHeapSize : null;
    let peakHeap = heapBefore ?? 0;
    let prevHeap = heapBefore ?? 0;
    let gcDrops = 0;
    return {
      sample() {
        if (!perfMem) return;
        const cur = perfMem.usedJSHeapSize;
        if (cur > peakHeap) peakHeap = cur;
        if (prevHeap - cur > 1024 * 1024) gcDrops += 1;
        prevHeap = cur;
      },
      finish() {
        return {
          supported: Boolean(perfMem),
          startBytes: heapBefore,
          peakBytes: perfMem ? peakHeap : null,
          endBytes: perfMem ? prevHeap : null,
          estimatedGcDrops: perfMem ? gcDrops : null,
        };
      },
    };
  }

  function trackSubmittedBenchReceipt(
    receipt: Extract<ReturnType<typeof renderer.draw>, { readonly ok: true }>['value'],
    measured: boolean,
    effectivePresentation: string,
    auditIndex: number,
    frameAudits: BenchFrameAuditRecord[],
    counters: BenchViolationCounters,
    completionTimestamps: number[],
    inFlight: Promise<void>[],
  ): void {
    let tracked: Promise<void>;
    tracked = receipt.completed
      .then((res) => {
        if (!res.ok) {
          errors.push(res.error.code);
          if (measured) {
            counters.failedCompletionFrames += 1;
            const rec = frameAudits[auditIndex];
            if (rec !== undefined) frameAudits[auditIndex] = { ...rec, completedOk: false };
          }
        }
        frameId = receipt.frameId;
        if (measured && effectivePresentation === 'ready' && res.ok) {
          completionTimestamps.push(performance.now());
        }
      })
      .finally(() => {
        const idx = inFlight.indexOf(tracked);
        if (idx >= 0) inFlight.splice(idx, 1);
      });
    inFlight.push(tracked);
  }

  function resolveLiveStream(cfg: BenchWindowConfig) {
    if (!cfg.enabled || !s05FullScene || s05FullScene.isFullRefMode()) return;
    return cfg.streamingControl === 'frozen-resident' ? undefined : s05FullScene;
  }

  async function runBenchLoopFrames(
    cfg: BenchWindowConfig,
    benchState: Options,
    qualityPreset: AlpineQualityPreset,
    exp: BenchBaselineExpectations,
  ) {
    const heapTracker = createBenchHeapTracker();
    let wasFaulted = false;
    const counters: BenchViolationCounters = {
      resizeCount: 0,
      unreadyPresentationFrames: 0,
      failedCompletionFrames: 0,
      pathMismatchFrames: 0,
      qualityMismatchFrames: 0,
      graphOrDeviceMismatchFrames: 0,
      unexpectedFallbacks: 0,
    };
    const cpuSubmitMs: number[] = [];
    const streamingStepMs: number[] = [];
    const readbackStallMs: number[] = [];
    const queueDepthSamples: number[] = [];
    const completionTimestamps: number[] = [];
    const frameAudits: BenchFrameAuditRecord[] = [];
    const inFlight: Promise<void>[] = [];
    const maxInFlight = Math.max(1, cfg.maxInFlight ?? 2);
    const faultSeq = Math.floor(Math.max(1, cfg.frames) / 2);
    function framePresentation<T>(fault: boolean, presented: T) {
      return fault && cfg.injectMiddleFrameFault === 'unready-presentation'
        ? ('compiling' as const)
        : presented;
    }
    const live = resolveLiveStream(cfg);
    function recordStep(started: number, stall = 0) {
      streamingStepMs.push(performance.now() - started);
      readbackStallMs.push(stall);
    }

    for (let i = 0; i < cfg.warmup + cfg.frames; i++) {
      if (inFlight.length >= maxInFlight) await inFlight[0];
      const curW = canvas.width;
      const curH = canvas.height;
      if (curW !== exp.startW || curH !== exp.startH) counters.resizeCount += 1;

      const measured = i >= cfg.warmup;
      const mSeq = i - cfg.warmup;
      const frameT = resolveBenchFrameTime(cfg, mSeq);
      if (cfg.trajectory !== undefined && measured) {
        move(frameT, curW / Math.max(1, curH), qualityPreset, undefined);
        last = { ...benchState, t: frameT };
        world.update(1 / 60).unwrap();
        propagateTransforms(world).unwrap();
      }

      const isFaultFrame = measured && mSeq === faultSeq;
      wasFaulted = applyBenchFrameFaultIfNeeded(
        cfg.injectMiddleFrameFault,
        isFaultFrame,
        wasFaulted,
        benchState,
        qualityPreset,
        frameT,
      );

      if (measured) queueDepthSamples.push(inFlight.length);
      const t0 = measured ? performance.now() : 0;
      if (live) {
        const step = cfg.streamingSyncReadback
          ? await live.stepCurrentView()
          : live.stepCurrentViewNonBlocking();
        if (measured) recordStep(t0, step?.readbackStallMs);
      }
      const receipt = checked(renderer.draw({ source, sampleTimeSeconds: frameT }));
      if (measured) cpuSubmitMs.push(performance.now() - t0);

      const effectivePresentation = framePresentation(isFaultFrame, receipt.presentation);
      let auditIndex = -1;
      if (measured) {
        auditIndex = frameAudits.length;
        frameAudits.push(
          auditSingleMeasuredBenchFrame(
            mSeq,
            frameT,
            curW,
            curH,
            effectivePresentation,
            receipt,
            exp,
            counters,
          ),
        );
        heapTracker.sample();
      } else if (receipt.preparationCompleted && receipt.presentation !== 'ready') {
        checked(await receipt.preparationCompleted);
      }

      trackSubmittedBenchReceipt(
        receipt,
        measured,
        effectivePresentation,
        auditIndex,
        frameAudits,
        counters,
        completionTimestamps,
        inFlight,
      );
    }

    if (wasFaulted) {
      checked(renderer.setProfile(profile(benchState)));
      move(cfg.t, canvas.width / canvas.height, qualityPreset, undefined);
      world.update(1 / 60).unwrap();
      propagateTransforms(world).unwrap();
    }
    await Promise.all(inFlight);
    return {
      counters,
      cpuSubmitMs,
      streamingStepMs,
      readbackStallMs,
      queueDepthSamples,
      completionTimestamps,
      frameAudits,
      heap: heapTracker.finish(),
    };
  }

  async function benchWindow(cfg: BenchWindowConfig) {
    await drain();
    const qualityPreset: AlpineQualityPreset = cfg.qualityPreset ?? 'matched-fxaa';
    const benchState: Options = {
      t: cfg.t,
      vb: cfg.vb,
      px: cfg.px,
      enabled: cfg.enabled,
      display: 'lit',
      qualityPreset,
    };
    syncRendererMode(benchState);
    const initialT = cfg.trajectory !== undefined ? cfg.trajectory.startT : benchState.t;
    move(initialT, canvas.width / canvas.height, qualityPreset, undefined);
    last = { ...benchState, t: initialT };
    world.update(1 / 60).unwrap();
    propagateTransforms(world).unwrap();

    const primedReceipt = await primeReadyPipelineForBench(initialT);
    const baselineInspect = renderer.inspect({
      fields: ['clusterLod', 'visibilityBuffer', 'temporal', 'ssr', 'observation'],
    });
    const beforeReadbacks = baselineInspect.observation?.resourceStats?.readbackCount ?? 0;
    const exp: BenchBaselineExpectations = {
      startW: canvas.width,
      startH: canvas.height,
      expectedDeviceGen: primedReceipt.deviceGeneration,
      expectedGraphGen: primedReceipt.graphGeneration ?? 0,
      expectedTemporalMode: baselineInspect.temporal?.mode ?? 'fxaa',
      expectedSsrStatus: baselineInspect.ssr?.status ?? 'not-requested',
      expectedVb: cfg.vb,
      expectedEnabled: cfg.enabled,
    };

    const beforeStreamingTel = s05FullScene?.getTelemetry() ?? null;
    const streamingMode =
      s05FullScene === undefined || !cfg.enabled
        ? 'disabled'
        : s05FullScene.isFullRefMode()
          ? 'full-resident-ref'
          : (cfg.streamingControl ?? 'live-streaming');

    const loop = await runBenchLoopFrames(cfg, benchState, qualityPreset, exp);
    if (errors.length > 0) throw Error(errors[0]);
    const afterStreamingTel = s05FullScene?.getTelemetry() ?? null;
    function streamingDelta() {
      return afterStreamingTel !== null
        ? {
            gpuDispatchDelta:
              afterStreamingTel.gpuDispatchCount - (beforeStreamingTel?.gpuDispatchCount ?? 0),
            cpuEvaluationDelta:
              afterStreamingTel.cpuEvaluationCount - (beforeStreamingTel?.cpuEvaluationCount ?? 0),
            fetchesStartedDelta:
              afterStreamingTel.totalFetchRequestsStarted -
              (beforeStreamingTel?.totalFetchRequestsStarted ?? 0),
            evictionsDelta:
              afterStreamingTel.totalEvictions - (beforeStreamingTel?.totalEvictions ?? 0),
            gpuBuffersCreatedDelta:
              afterStreamingTel.gpuBuffersCreated - (beforeStreamingTel?.gpuBuffersCreated ?? 0),
            gpuBufferBytesCreatedDelta:
              afterStreamingTel.gpuBufferBytesCreated -
              (beforeStreamingTel?.gpuBufferBytesCreated ?? 0),
            reusedGpuBufferDispatchesDelta:
              afterStreamingTel.reusedGpuBufferDispatches -
              (beforeStreamingTel?.reusedGpuBufferDispatches ?? 0),
            finalUnmetGroupCount: afterStreamingTel.currentUnmetGroupCount,
            peakSimultaneousLiveGpuBytes: afterStreamingTel.ledger.peakSimultaneousLiveGpuBytes,
            withinGpuBudget: afterStreamingTel.ledger.withinGpuBudget,
          }
        : null;
    }

    const completedIntervals: number[] = [];
    for (let i = 1; i < loop.completionTimestamps.length; i++) {
      completedIntervals.push(
        Number(
          ((loop.completionTimestamps[i] ?? 0) - (loop.completionTimestamps[i - 1] ?? 0)).toFixed(
            4,
          ),
        ),
      );
    }
    const afterInspect = renderer.inspect({
      fields: ['clusterLod', 'visibilityBuffer', 'temporal', 'ssr', 'observation'],
    });
    const afterReadbacks = afterInspect.observation?.resourceStats?.readbackCount ?? 0;

    return {
      buildId: `${ALPINE_SSR_BUILD.sourceHead}:${ALPINE_SSR_BUILD.buildSha256.slice(0, 12)}`,
      executionThread,
      qualityPreset,
      width: canvas.width,
      height: canvas.height,
      resizeCount: loop.counters.resizeCount,
      readbackOccurred: afterReadbacks > beforeReadbacks,
      actualVb: Boolean(afterInspect.visibilityBuffer?.active),
      actualClusterLod: Boolean(afterInspect.clusterLod?.active),
      effectiveTemporalMode: afterInspect.temporal?.mode ?? 'unknown',
      effectiveSsrStatus: afterInspect.ssr?.status ?? 'unknown',
      gpuTimingSupported: Boolean(afterInspect.clusterLod?.gpuTimingAvailable),
      unreadyPresentationFrames: loop.counters.unreadyPresentationFrames,
      failedCompletionFrames: loop.counters.failedCompletionFrames,
      pathMismatchFrames: loop.counters.pathMismatchFrames,
      qualityMismatchFrames: loop.counters.qualityMismatchFrames,
      graphOrDeviceMismatchFrames: loop.counters.graphOrDeviceMismatchFrames,
      unexpectedFallbacks: loop.counters.unexpectedFallbacks,
      measuredFramesSubmitted: cfg.frames,
      streamingMode,
      streamingStats: streamingDelta(),
      cpuSubmitMs: loop.cpuSubmitMs,
      streamingStepMs: loop.streamingStepMs,
      readbackStallMs: loop.readbackStallMs,
      completedIntervals,
      queueDepthSamples: loop.queueDepthSamples,
      frameAudits: loop.frameAudits,
      heap: loop.heap,
    };
  }

  async function capture() {
    await drain();
    if (!recorder) throw Error('Start with capture enabled');
    const pendingCapture = recorder.captureFrame();
    (await recorder.frameBoundary()).unwrap();
    await render(last);
    const tape = (await pendingCapture).unwrap();
    return tape.bytes;
  }

  return {
    render,
    summary,
    inventory,
    benchWindow,
    capture,
    content,
    drain,
    s02Streaming,
    s04Multimaterial,
    s05FullScene,
  };
}
