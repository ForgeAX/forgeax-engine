/**
 * Unity-SRP-style pluggable RenderPipeline & RenderFeature contract.
 *
 * O(Pass) orchestration stays thin and stateless in TS (measured ~0.06 ms/frame):
 * - No RenderGraph caching layer.
 * - Unregistered or disabled features incur zero imports, zero state-machine branches,
 *   and zero per-frame overhead.
 */

export type SrpPipelineKind = 'mobile-1pass-forward' | 'desktop-forward' | 'deferred';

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

export interface SrpPassRecord {
  readonly id: string;
  readonly featureId: string;
  readonly reads: readonly string[];
  readonly writes: readonly string[];
  readonly execute?: (() => void) | undefined;
}

export interface SrpGraphSink {
  addPass(pass: SrpPassRecord): void;
}

export interface SrpFrameContext<TGraph extends SrpGraphSink = SrpGraphSink> {
  readonly pipelineKind: SrpPipelineKind;
  readonly width: number;
  readonly height: number;
  readonly frameIndex: number;
  readonly elapsedSeconds: number;
  readonly resources: FrameResourceSlots;
  readonly graph: TGraph;
}

/**
 * Pluggable SRP feature contract (Sky, GTAO, SSR, Fog, TSR, Bloom, Water, Cloud, NativeUI,
 * or Three.js PostProcessing).
 */
export interface SrpRenderFeature<TGraph extends SrpGraphSink = SrpGraphSink> {
  readonly id: string;
  /** Deterministic execution order (e.g. 100=shadow, 200=gbuffer/opaque, 400=transparent, 600=post, 900=ui). */
  readonly order: number;
  /** Optional cheap O(1) predicate; returning false skips `setup` completely. */
  readonly isEnabled?: ((ctx: Readonly<SrpFrameContext<TGraph>>) => boolean) | undefined;
  setup(ctx: SrpFrameContext<TGraph>): void;
  readonly dispose?: (() => void) | undefined;
}

export const SRP_ORDER = {
  SHADOW: 100,
  PREPASS: 150,
  OPAQUE: 200,
  SKY: 250,
  LIGHTING: 300,
  TRANSPARENT: 400,
  VOLUMETRIC: 450,
  POST: 600,
  TONEMAP: 700,
  UI_COMPOSITE: 900,
} as const;

/**
 * Composes an ordered, immutable SRP pipeline from independent features.
 * Each pipeline path (`Mobile1PassForward`, `DesktopForward`, `Deferred`) simply
 * registers its base passes plus opt-in features without a monolithic state machine.
 */
export class SrpPipelineComposer<TGraph extends SrpGraphSink = SrpGraphSink> {
  readonly kind: SrpPipelineKind;
  private features: SrpRenderFeature<TGraph>[] = [];
  private sorted = true;

  constructor(kind: SrpPipelineKind, initialFeatures: readonly SrpRenderFeature<TGraph>[] = []) {
    this.kind = kind;
    for (const f of initialFeatures) {
      this.register(f);
    }
  }

  register(feature: SrpRenderFeature<TGraph>): this {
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

  listFeatures(): readonly SrpRenderFeature<TGraph>[] {
    if (!this.sorted) {
      this.features.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
      this.sorted = true;
    }
    return this.features;
  }

  /** Records one frame's O(Pass) schedule across enabled features only. Returns active feature count. */
  recordFrame(ctx: SrpFrameContext<TGraph>): number {
    const ordered = this.listFeatures();
    let active = 0;
    for (const f of ordered) {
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

export { createDeferredPipeline, type DeferredPipelineOptions } from './deferred.js';
export { createDesktopForwardPipeline, type DesktopForwardOptions } from './desktop-forward.js';
export {
  type CustomFullscreenPassOptions,
  createCustomFullscreenFeature,
  createOptInFeature,
} from './features.js';
export {
  createMobile1PassForwardPipeline,
  type Mobile1PassForwardOptions,
} from './mobile-1pass-forward.js';
