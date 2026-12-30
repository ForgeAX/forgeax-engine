import {
  type CloudRasterReason,
  type CloudViewInspection,
  KernelError,
  type KernelStandardPipelineFrame,
  type TemporalHistoryPool,
  type TemporalHistorySlot,
} from '@forgeax/engine-render-kernel';
import type { TemporalHistoryCommitContext } from '@forgeax/engine-shader/kernel-frame';
import { CLOUD_KERNEL_FEATURE, type CloudKernelLayer } from '../kernel-types';
import { type CloudFrameState, CloudFrameUniform, captureCloudCamera } from './frame';
import { cloudRayBudget, cloudTraceControls } from './policy';
import { type CloudViewLayout, cloudPixelOffset } from './view';

const CHANNELS = ['cloud-color', 'cloud-depth', 'cloud-closest'] as const;

export interface CloudPlan {
  readonly layout: CloudViewLayout;
  readonly rasterReason: CloudRasterReason | undefined;
  readonly minMax: boolean;
  readonly emptySpace: boolean;
  readonly forward: boolean;
}

interface Submission extends CloudFrameState {
  readonly epoch: number;
  readonly layer: CloudKernelLayer;
  readonly plan: CloudPlan;
  readonly frame: number;
  readonly phaseIndex: number;
  readonly resetReasons: readonly string[];
  readonly resetCount: number;
  readonly controls: ReturnType<typeof cloudTraceControls>;
  readonly capture: boolean;
  drawn: boolean;
}

interface View {
  readonly key: string;
  readonly scope: string;
  readonly slots: TemporalHistorySlot[];
  readonly uniforms: CloudFrameUniform;
  previous: Submission | undefined;
  pending: Submission | undefined;
  projection: Float32Array;
}

function createView(key: string): View {
  return {
    key,
    scope: `${CLOUD_KERNEL_FEATURE}:${key}`,
    slots: [],
    uniforms: new CloudFrameUniform(),
    previous: undefined,
    pending: undefined,
    projection: new Float32Array(16),
  };
}

function describeView(key: string, current: Submission): CloudViewInspection {
  const { layer, layout, plan } = current;
  const {
    material,
    rendering,
    textures,
    owner,
    blueNoise,
    blueNoiseAtlas,
    lighting: _lighting,
    groundAlbedo,
    ...values
  } = layer;
  return {
    viewId: key,
    frame: current.frame,
    owner,
    path: plan.rasterReason ? 'raster' : 'compute',
    rasterReason: plan.rasterReason,
    mode: layout.mode,
    upsamplingMode: layout.upsamplingMode,
    sceneSize: layout.scene,
    traceSize: layout.trace,
    reconstructionSize: layout.reconstruct,
    pixelOffset: current.offset,
    historyUsed: current.previous !== undefined,
    historyResets: current.resetCount,
    resetReasons: current.resetReasons,
    preExposure: current.camera.preExposure,
    ...cloudRayBudget(layer, rendering, current.capture),
    blueNoise,
    blueNoiseAtlas,
    emptySpaceSkipping: plan.emptySpace,
    materialGuid: material.materialGuid,
    instanceGuid: material.instanceGuid,
    instanceHandle: material.instanceHandle,
    instanceRevision: material.instanceRevision,
    programIdentity: material.programIdentity,
    cookIdentity: material.cookIdentity,
    materialValues: material.values,
    textures: material.textures.map((texture, index) => ({
      guid: texture.guid,
      revision: texture.revision,
      id: Number(textures[index]),
    })),
    layer: {
      ...values,
      groundAlbedo: Array.from(groundAlbedo),
      planetRadiusMeters: layer.lighting.planetRadiusMeters ?? layer.planetRadiusMeters,
      shadowDistanceMeters: Math.max(100, layer.shadowDistanceMeters),
    },
    rendering: {
      ...rendering,
      ...current.controls,
      ...(layout.upsamplingMode === undefined ? {} : { upsamplingMode: layout.upsamplingMode }),
    },
  };
}

/** The shared history pool owns all textures, resizing and submit/discard epochs.
 * This class owns only the camera and phase paired with those exact textures. */
export class CloudViewHistory {
  private readonly views = new Map<string, View>();
  private resetVersion = 0;
  lastError: KernelError | undefined;
  constructor(private readonly pool: TemporalHistoryPool) {
    pool.registerCommitHook(CLOUD_KERNEL_FEATURE, (context) => this.settle(context, true));
    pool.registerDiscardHook(CLOUD_KERNEL_FEATURE, (context) => this.settle(context, false));
  }

  private release(view: View): void {
    for (const name of CHANNELS) this.pool.release(name, view.scope);
    view.slots.length = 0;
    view.previous = view.pending = undefined;
    this.views.delete(view.key);
  }

  reset(): void {
    for (const view of this.views.values()) this.release(view);
    this.lastError = undefined;
    this.resetVersion++;
  }

  dispose(): void {
    this.reset();
    this.pool.unregisterCommitHook(CLOUD_KERNEL_FEATURE);
    this.pool.unregisterDiscardHook(CLOUD_KERNEL_FEATURE);
  }

  inspect() {
    const views: Record<string, CloudViewInspection> = Object.create(null);
    let historyBytes = 0;
    let stagedHistoryBytes = 0;
    for (const view of this.views.values()) {
      if (view.previous) views[view.key] = describeView(view.key, view.previous);
      for (const name of CHANNELS) {
        const lifecycle = this.pool.peekEntryLifecycle(name, view.scope);
        historyBytes += lifecycle.committedBytes;
        stagedHistoryBytes += lifecycle.stagedBytes;
      }
    }
    return { views, historyBytes, stagedHistoryBytes };
  }

  private settle(context: TemporalHistoryCommitContext, submitted: boolean): void {
    let mainSubmitted = false;
    for (const view of this.views.values()) {
      const pending = view.pending;
      if (!pending || (!context.unscoped && !context.epochs.has(pending.epoch))) continue;
      if (submitted && pending.drawn) {
        mainSubmitted ||= !pending.capture;
        view.projection = view.previous?.camera.projection ?? new Float32Array(16);
        if (!pending.layout.reconstruct && view.slots.length) {
          for (const name of CHANNELS) this.pool.release(name, view.scope);
          view.slots.length = 0;
        }
        view.previous = pending;
        this.lastError = undefined;
      }
      view.pending = undefined;
      if (!view.previous) this.release(view);
    }
    // A complete host batch contains the active views. A capture-only submission
    // must never expire a main view or advance its checkerboard.
    if (mainSubmitted) {
      for (const view of this.views.values()) {
        if (view.pending || !view.previous || context.unscoped) continue;
        if (!context.epochs.has(view.previous.epoch)) this.release(view);
      }
    }
  }

  private acquire(view: View, plan: CloudPlan): boolean {
    const size = plan.layout.reconstruct;
    if (!size) return true;
    const count = plan.minMax ? 3 : 2;
    for (let i = 0; i < count; i++) {
      const name = CHANNELS[i] as string;
      const allocated = this.pool.acquire(
        name,
        { width: size[0], height: size[1], format: 'rgba16float' },
        view.scope,
      );
      if (!allocated.ok) {
        this.lastError = allocated.error;
        this.pool.unmarkTouched({ viewKeys: [view.scope] });
        return false;
      }
      // Like TemporalUpscaler, read the last submitted extent during a staged resolution change.
      const slot = allocated.value;
      const previous = slot.historyValid ? undefined : this.pool.peek(name, view.scope);
      view.slots[i] = previous?.historyValid
        ? { ...slot, read: previous.read, historyValid: true }
        : slot;
    }
    return true;
  }

  private resetReasons(
    previous: Submission | undefined,
    camera: CloudFrameState['camera'],
    plan: CloudPlan,
    layer: CloudKernelLayer,
    capture: boolean,
  ): string[] {
    const reasons: string[] = [];
    if (!previous) {
      reasons.push(this.resetVersion ? 'reset' : 'first-frame');
    } else {
      if (camera.historyVersion !== previous.camera.historyVersion) reasons.push('camera-cut');
      if (previous.layout.mode !== plan.layout.mode) reasons.push('mode');
      if (previous.plan.minMax !== plan.minMax) reasons.push('depth-layout');
      if (previous.layer.owner !== layer.owner) reasons.push('owner');
      if (previous.layer.material.programIdentity !== layer.material.programIdentity)
        reasons.push('material');
    }
    if (capture) reasons.push('capture');
    return reasons;
  }

  prepare(
    frame: KernelStandardPipelineFrame,
    layer: CloudKernelLayer,
    plan: CloudPlan,
  ): View | undefined {
    const capture = frame.camera.skipTemporal === true;
    const identity = frame.camera.viewHistoryKey ?? 'main';
    const key = capture ? `capture:${identity}` : identity;
    let view = this.views.get(key);
    if (!view) {
      view = createView(key);
      this.views.set(key, view);
    }
    const epoch = this.pool.currentTouchEpoch;
    if (view.pending?.epoch === epoch) return view;
    const previous = view.previous;
    const layout = plan.layout;
    const camera = captureCloudCamera(frame, view.projection);
    const reasons = this.resetReasons(previous, camera, plan, layer, capture);

    if (!this.acquire(view, plan)) {
      if (!previous) this.release(view);
      return undefined;
    }
    if (previous && layout.reconstruct && view.slots.some((slot) => !slot.historyValid))
      reasons.push('missing-history');
    const history = layout.reconstruct && !reasons.length ? previous : undefined;
    const frameIndex = (previous?.frame ?? 0) + 1;
    const phaseIndex = reasons.length ? 0 : (previous?.phaseIndex ?? -1) + 1;
    const pending: Submission = {
      epoch,
      layer,
      plan,
      camera,
      layout,
      capture,
      frame: frameIndex,
      phaseIndex,
      noiseFrame: frameIndex,
      offset: cloudPixelOffset(layout.mode, phaseIndex),
      previous: history?.camera,
      previousSize: history?.layout.reconstruct,
      forward: plan.forward,
      emptySpace: plan.emptySpace,
      resetCount: (previous?.resetCount ?? 0) + Number(!!layout.reconstruct && !history),
      resetReasons: reasons,
      controls: cloudTraceControls(layer.rendering, layout, plan.emptySpace, frame.elapsedSeconds),
      drawn: false,
    };
    if (!view.uniforms.write(frame, layer, pending, pending.controls)) {
      this.pool.unmarkTouched({ viewKeys: [view.scope] });
      if (!previous) this.release(view);
      this.lastError = new KernelError({
        code: 'kernel-delta-malformed',
        owner: CLOUD_KERNEL_FEATURE,
        expected: 'a finite cloud view',
        hint: 'check the camera transform, projection and pre-exposure',
      });
      return undefined;
    }
    view.pending = pending;
    return view;
  }
}
