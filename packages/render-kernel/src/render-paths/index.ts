/**
 * Pluggable kernel RenderPipeline & RenderFeature contract.
 *
 * O(Pass) orchestration stays thin and stateless in TS (measured ~0.06 ms/frame):
 * - No speculative RenderGraph caching layer inside RenderPath recording.
 * - Unregistered or disabled features incur zero imports, zero state-machine branches,
 *   and zero per-frame overhead (`isEnabled === false` -> 0 Passes, 0 Resources, 0 Branches).
 */

import type {
  KernelStandardGraphTopology,
  KernelStandardPipelineFrame,
  StandardGraphTargets,
} from '@forgeax/engine-shader/kernel-frame';
import { err, type KernelError, ok, type Result } from '../errors.js';
import type {
  KernelPipelineTargets,
  KernelRenderFeature,
  KernelRenderFeatureStage,
  KernelRenderGraphBuilderLike,
} from '../graph/types.js';

export type RenderPathKind = 'mobile-1pass-forward' | 'desktop-forward' | 'deferred';

/** Canonical per-frame transient/persistent texture resource slots shared across RenderFeatures. */
export interface FrameResourceSlots {
  sceneColor?: number;
  sceneDepth?: number;
  gbufferAlbedo?: number;
  gbufferNormal?: number;
  gbufferMaterial?: number;
  shadowAtlas?: number;
  motionVectors?: number;
  historyColor?: number;
  uiTarget?: number;
}

export interface RenderPathPassRecord {
  readonly id: string;
  readonly featureId: string;
  readonly reads: readonly string[];
  readonly writes: readonly string[];
  readonly execute?: (() => void) | undefined;
}

export interface RenderPathGraphSink {
  addPass(pass: RenderPathPassRecord): void;
}

export interface RenderPathFrameContext<TGraph extends RenderPathGraphSink = RenderPathGraphSink> {
  readonly pipelineKind: RenderPathKind;
  readonly width: number;
  readonly height: number;
  readonly frameIndex: number;
  readonly elapsedSeconds: number;
  readonly resources: FrameResourceSlots;
  readonly graph: TGraph;
}

/** Real GPU KernelRenderGraph sink backed by `KernelRenderGraphBuilderLike`. */
export interface RenderPathKernelGraphSink extends RenderPathGraphSink {
  readonly builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>;
  readonly topology: KernelStandardGraphTopology;
  readonly allocated: StandardGraphTargets;
  readonly pipelineTargets: KernelPipelineTargets;
  readonly requestedFeatures: readonly KernelRenderFeature<KernelStandardPipelineFrame>[];
  readonly recordedPasses: RenderPathPassRecord[];
  fail(error: KernelError): void;
  readonly firstError: KernelError | undefined;
}

export type RenderPathKernelFrameContext = RenderPathFrameContext<RenderPathKernelGraphSink>;

/**
 * Pluggable RenderPath feature contract (Sky, Shadow, GTAO, SSR, Fog, TemporalUpscaler, TAA, DynamicGi, Bloom,
 * Tonemap/Output, Water, Cloud, VFX, Decals, CapsuleShadow, NativeUI, or Three.js PostProcessing).
 */
export interface RenderPathFeature<TGraph extends RenderPathGraphSink = RenderPathGraphSink> {
  readonly id: string;
  /** Deterministic execution order (e.g. 100=shadow, 200=gbuffer/opaque, 400=transparent, 600=post, 900=ui). */
  readonly order: number;
  /** True when feature consumes unblitted scene color on-chip (e.g. Vello TBDR fused Native UI). */
  readonly consumesUnblittedSceneColor?: boolean | undefined;
  /** Optional cheap O(1) predicate; returning false skips `setup` completely (0 passes, 0 resources). */
  readonly isEnabled?: ((ctx: Readonly<RenderPathFrameContext<TGraph>>) => boolean) | undefined;
  setup(ctx: RenderPathFrameContext<TGraph>): void;
  readonly dispose?: (() => void) | undefined;
}

export const RENDER_PATH_ORDER = {
  BEFORE_SHADOW: 80,
  SHADOW: 100,
  AFTER_SHADOW: 120,
  PREPASS: 150,
  BEFORE_OPAQUE: 180,
  OPAQUE: 200,
  AFTER_DEPTH: 220,
  SKY: 250,
  LIGHTING: 300,
  AFTER_OPAQUE: 330,
  BEFORE_MEDIUM: 360,
  BEFORE_TRANSPARENT: 380,
  TRANSPARENT: 400,
  VOLUMETRIC: 450,
  AFTER_TRANSPARENT: 480,
  BEFORE_POST: 550,
  AFTER_MOTION_BLUR: 580,
  POST: 600,
  TONEMAP: 700,
  AFTER_TONEMAP: 740,
  AFTER_POST: 800,
  UI_COMPOSITE: 900,
} as const;

export const RENDER_PATH_STAGE_ORDER: Readonly<Record<KernelRenderFeatureStage, number>> = {
  'before-shadow': RENDER_PATH_ORDER.BEFORE_SHADOW,
  'after-shadow': RENDER_PATH_ORDER.AFTER_SHADOW,
  environment: RENDER_PATH_ORDER.AFTER_SHADOW + 5,
  'before-scene': RENDER_PATH_ORDER.BEFORE_OPAQUE - 5,
  'before-opaque': RENDER_PATH_ORDER.BEFORE_OPAQUE,
  'after-depth': RENDER_PATH_ORDER.AFTER_DEPTH,
  'after-opaque-visible': RENDER_PATH_ORDER.AFTER_OPAQUE - 5,
  'after-opaque': RENDER_PATH_ORDER.AFTER_OPAQUE,
  'before-medium': RENDER_PATH_ORDER.BEFORE_MEDIUM,
  'before-transparent': RENDER_PATH_ORDER.BEFORE_TRANSPARENT,
  'after-transparent': RENDER_PATH_ORDER.AFTER_TRANSPARENT,
  scene: RENDER_PATH_ORDER.AFTER_TRANSPARENT + 10,
  'before-post': RENDER_PATH_ORDER.BEFORE_POST,
  'after-motion-blur': RENDER_PATH_ORDER.AFTER_MOTION_BLUR,
  post: RENDER_PATH_ORDER.POST,
  'after-tonemap': RENDER_PATH_ORDER.AFTER_TONEMAP,
  'after-post': RENDER_PATH_ORDER.AFTER_POST,
  'before-present': RENDER_PATH_ORDER.UI_COMPOSITE,
};

/**
 * Composes an ordered RenderPath pipeline from independent features.
 * Each pipeline path (`Mobile1PassForward`, `DesktopForward`, `Deferred`) registers
 * its base passes plus opt-in features without a monolithic conditional state machine.
 */
export class RenderPathComposer<TGraph extends RenderPathGraphSink = RenderPathGraphSink> {
  readonly kind: RenderPathKind;
  private features: RenderPathFeature<TGraph>[] = [];
  private sorted = true;

  constructor(kind: RenderPathKind, initialFeatures: readonly RenderPathFeature<TGraph>[] = []) {
    this.kind = kind;
    for (const f of initialFeatures) {
      this.register(f);
    }
  }

  register(feature: RenderPathFeature<TGraph>): this {
    const idx = this.features.findIndex((f) => f.id === feature.id);
    if (idx >= 0) {
      this.features[idx] = feature;
    } else {
      this.features.push(feature);
    }
    this.sorted = false;
    return this;
  }

  unregister(featureId: string): boolean {
    const idx = this.features.findIndex((f) => f.id === featureId);
    if (idx < 0) return false;
    const [removed] = this.features.splice(idx, 1);
    removed?.dispose?.();
    return true;
  }

  get featureCount(): number {
    return this.features.length;
  }

  listFeatures(): readonly RenderPathFeature<TGraph>[] {
    if (!this.sorted) {
      this.features.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
      this.sorted = true;
    }
    return this.features;
  }

  /** Records one frame's O(Pass) schedule across enabled features only. Returns active feature count. */
  recordFrame(ctx: RenderPathFrameContext<TGraph>): number {
    const ordered = this.listFeatures();
    let active = 0;
    for (let i = 0; i < ordered.length; i += 1) {
      const f = ordered[i];
      if (f === undefined) continue;
      if (f.isEnabled && !f.isEnabled(ctx)) continue;
      f.setup(ctx);
      active += 1;
    }
    return active;
  }

  dispose(): void {
    for (const f of this.features) {
      f.dispose?.();
    }
    this.features = [];
    this.sorted = true;
  }
}

export function createRenderPathGraphContext(
  pipelineKind: RenderPathKind,
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  allocated: StandardGraphTargets,
  requestedFeatures: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
): {
  readonly ctx: RenderPathKernelFrameContext;
  readonly toResult: () => Result<void, KernelError>;
} {
  let firstError: KernelError | undefined;
  const recordedPasses: RenderPathPassRecord[] = [];
  const sink: RenderPathKernelGraphSink = {
    builder,
    topology,
    allocated,
    pipelineTargets: allocated.targets,
    requestedFeatures,
    recordedPasses,
    get firstError() {
      return firstError;
    },
    addPass(pass) {
      recordedPasses.push(pass);
    },
    fail(error) {
      if (firstError === undefined) firstError = error;
    },
  };
  const width = Math.max(1, topology.surfaceWidth ?? 1);
  const height = Math.max(1, topology.surfaceHeight ?? 1);
  const ctx: RenderPathKernelFrameContext = {
    pipelineKind,
    width,
    height,
    frameIndex: 0,
    elapsedSeconds: 0,
    resources: {
      sceneColor: allocated.hdrColor.id,
      sceneDepth: allocated.mainDepth.id,
      uiTarget: allocated.outputTarget.id,
      ...(allocated.shadowDepth !== undefined ? { shadowAtlas: allocated.shadowDepth.id } : {}),
      ...(allocated.deferredGbuffer !== undefined
        ? {
            gbufferAlbedo: allocated.deferredGbuffer.albedo.id,
            gbufferNormal: allocated.deferredGbuffer.normalPacked.id,
            gbufferMaterial: allocated.deferredGbuffer.specular.id,
          }
        : {}),
    },
    graph: sink,
  };
  return {
    ctx,
    toResult: () => (firstError !== undefined ? err(firstError) : ok(undefined)),
  };
}

export {
  createDeferredKernelPipeline,
  createDeferredPipeline,
  type DeferredPipelineOptions,
} from './deferred.js';
export {
  createDesktopForwardKernelPipeline,
  createDesktopForwardPipeline,
  type DesktopForwardOptions,
} from './desktop-forward.js';
export {
  compileOrReuseRenderPathGraph,
  createRenderPathPipeline,
  type ExecuteRenderPathFrameInput,
  executeRenderPathFrame,
  renderPathNameForKind,
  selectRenderPathKind,
} from './executor.js';
export {
  adaptKernelFeatureToRenderPath,
  adaptRenderPathFeatureToKernel,
  type CustomFullscreenKernelFeatureOptions,
  type CustomFullscreenPassOptions,
  createCustomFullscreenFeature,
  createCustomFullscreenKernelFeature,
  createFusedNativeUiKernelFeature,
  createOptInFeature,
  type FusedNativeUiKernelFeatureOptions,
  runRenderPathStageFeatures,
} from './features.js';
export {
  createMobile1PassForwardKernelPipeline,
  createMobile1PassForwardPipeline,
  type Mobile1PassForwardOptions,
} from './mobile-1pass-forward.js';
export type { KernelStandardPipelineRuntimeDeps } from './stages/targets.js';
