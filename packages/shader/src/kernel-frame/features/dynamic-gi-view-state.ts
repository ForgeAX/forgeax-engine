// Per-view DynamicGI temporal state isolation and multi-view registry.

import type { KernelStandardPipelineFrame } from '../types.js';
import { DynamicGiGlobalLightingTracker } from './dynamic-gi-lighting-state.js';
import {
  finishSparseRcFrame,
  resetSparseRcState,
  type SparseRcResources,
} from './dynamic-gi-sparse-rc-passes.js';
import {
  finishTranslucencyVolumeRcFrame,
  type TranslucencyVolumeResources,
} from './dynamic-gi-translucency-volume-passes.js';

/** Maximum concurrent active views tracked by DynamicGI multi-view temporal isolation. */
export const DYNAMIC_GI_MAX_VIEWS = 4;

/** Canonical key for the primary / single-view camera (zero extra GPU memory on single-view scenes). */
export const DEFAULT_DYNAMIC_GI_VIEW_KEY = 'default';

/** Default idle-frame threshold before unused secondary view states are evicted and reclaimed. */
export const DEFAULT_DYNAMIC_GI_VIEW_MAX_IDLE_FRAMES = 8;

/**
 * Structural view classification fields inspected by `shouldSkipDynamicGiForView` and
 * `resolveDynamicGiViewKey`. Any `KernelStandardPipelineFrame` satisfies this type directly.
 */
export interface DynamicGiViewClassificationFrame {
  readonly viewKey?: string | undefined;
  readonly isPlanarReflection?: boolean | undefined;
  readonly isReflectionCapture?: boolean | undefined;
  readonly viewRole?: string | undefined;
  readonly camera?: {
    readonly viewHistoryKey?: string | undefined;
    readonly viewKey?: string | undefined;
    readonly isPlanarReflection?: boolean | undefined;
    readonly isReflectionCapture?: boolean | undefined;
    readonly viewRole?: string | undefined;
    readonly skipTemporal?: boolean | undefined;
    readonly planarPrefilter?: unknown;
  };
}

function isCaptureViewRole(role: string | undefined): boolean {
  return (
    role === 'planar-reflection' ||
    role === 'reflection-capture' ||
    role === 'reflection' ||
    role === 'probe'
  );
}

/**
 * Skips DynamicGI temporal updates and feature execution for secondary capture views
 * (`isPlanarReflection`, `isReflectionCapture`, `skipTemporal`, and `'reflection'` / `'probe'`
 * capture roles) so reflection captures never corrupt main-view temporal history or Surface Cache state.
 */
export function shouldSkipDynamicGiForView(
  frame: KernelStandardPipelineFrame | DynamicGiViewClassificationFrame | undefined,
): boolean {
  if (frame === undefined) return false;
  const f = frame as DynamicGiViewClassificationFrame;
  const cam = f.camera;
  if (f.isPlanarReflection === true || cam?.isPlanarReflection === true) return true;
  if (f.isReflectionCapture === true || cam?.isReflectionCapture === true) return true;
  if (cam?.planarPrefilter !== undefined || cam?.skipTemporal === true) return true;
  return isCaptureViewRole(f.viewRole ?? cam?.viewRole);
}

/**
 * Resolves a deterministic per-view key for DynamicGI per-view state isolation.
 * Honors `KernelStandardCameraInput.viewHistoryKey` as well as explicit `viewKey` overrides.
 * Returns `DEFAULT_DYNAMIC_GI_VIEW_KEY` (`'default'`) when no explicit view identity is attached.
 */
function nonEmptyViewKey(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function resolveDynamicGiViewKey(
  frame: KernelStandardPipelineFrame | DynamicGiViewClassificationFrame | undefined,
): string {
  if (frame === undefined) return DEFAULT_DYNAMIC_GI_VIEW_KEY;
  const f = frame as DynamicGiViewClassificationFrame;
  return (
    nonEmptyViewKey(f.viewKey) ??
    nonEmptyViewKey(f.camera?.viewHistoryKey) ??
    nonEmptyViewKey(f.camera?.viewKey) ??
    DEFAULT_DYNAMIC_GI_VIEW_KEY
  );
}

/**
 * Derives a `TemporalHistoryPool` slot key scoped to a view.
 * Single-view (`'default'`) keeps the exact legacy `${featureName}.${slotTag}` key so existing
 * pools, tests, and single-view memory footprints remain unchanged.
 */
export function dynamicGiViewHistoryKey(
  featureName: string,
  viewKey: string,
  slotTag: string,
): string {
  return viewKey === DEFAULT_DYNAMIC_GI_VIEW_KEY
    ? `${featureName}.${slotTag}`
    : `${featureName}.view.${viewKey}.${slotTag}`;
}

/**
 * Per-view DynamicGI temporal and cache state. Global scene lighting (`lightingTracker`) is
 * scene-level and shared across views of the same scene unless explicitly overridden.
 */
export interface DynamicGiViewState {
  readonly viewKey: string;
  lastUsedTick: number;
  frameIndex: number;
  historyValid: boolean;
  reflHistoryValid: boolean;
  hasPrevVp: boolean;
  readonly prevUnjitteredVp: Float32Array;
  readonly pendingPrevVp: Float32Array;
  readonly prevCamPos: [number, number, number];
  readonly pendingPrevCamPos: [number, number, number];
  prevPreExposure: number;
  cachedPreExposure: number;
  cachedPreExposureInitialized: boolean;
  hasPendingFrame: boolean;
  pendingRcFinish: boolean;
  hasLastHistoryVersion: boolean;
  lastHistoryVersion: number;
  pendingHistoryVersion: number;
  hasLastPreViewTranslation: boolean;
  readonly lastPreViewTranslation: [number, number, number];
  readonly pendingPreViewTranslation: [number, number, number];
  rcState: SparseRcResources | undefined;
  tvState: TranslucencyVolumeResources | undefined;
  /** Shared scene-level global/local lighting tracker. */
  readonly lightingTracker: DynamicGiGlobalLightingTracker;
}

export type DynamicGiViewTemporalResetReason = 'history-version' | 'pre-view-translation';

export function createDynamicGiViewState(
  viewKey: string,
  lightingTracker: DynamicGiGlobalLightingTracker,
  initialTick = 0,
): DynamicGiViewState {
  return {
    viewKey,
    lastUsedTick: initialTick,
    frameIndex: 0,
    historyValid: false,
    reflHistoryValid: false,
    hasPrevVp: false,
    prevUnjitteredVp: new Float32Array(16),
    pendingPrevVp: new Float32Array(16),
    prevCamPos: [0, 0, 0],
    pendingPrevCamPos: [0, 0, 0],
    prevPreExposure: 1.0,
    cachedPreExposure: 1.0,
    cachedPreExposureInitialized: false,
    hasPendingFrame: false,
    pendingRcFinish: false,
    hasLastHistoryVersion: false,
    lastHistoryVersion: 0,
    pendingHistoryVersion: 0,
    hasLastPreViewTranslation: false,
    lastPreViewTranslation: [0, 0, 0],
    pendingPreViewTranslation: [0, 0, 0],
    rcState: undefined,
    tvState: undefined,
    lightingTracker,
  };
}

/**
 * Detects camera cuts (`camera.historyVersion` change) and LWC anchor shifts
 * (`camera.preViewTranslation` change) for a view. When either changes, resets the view's
 * temporal history and Sparse RC/TV state cleanly and returns the reset reason so the caller
 * can invalidate the view's `TemporalHistoryPool` slots.
 */
export function checkDynamicGiViewTemporalContinuity(
  view: DynamicGiViewState,
  frame:
    | KernelStandardPipelineFrame
    | {
        readonly camera?:
          | {
              readonly historyVersion?: number | undefined;
              readonly preViewTranslation?: readonly [number, number, number] | undefined;
            }
          | undefined;
      },
): DynamicGiViewTemporalResetReason | undefined {
  const cam = frame.camera;
  const historyVersion = cam?.historyVersion ?? 0;
  const pvt = cam?.preViewTranslation;
  const px = pvt?.[0] ?? 0;
  const py = pvt?.[1] ?? 0;
  const pz = pvt?.[2] ?? 0;

  let reason: DynamicGiViewTemporalResetReason | undefined;
  if (view.hasLastHistoryVersion && view.lastHistoryVersion !== historyVersion) {
    reason = 'history-version';
  } else if (
    view.hasLastPreViewTranslation &&
    (Math.abs(view.lastPreViewTranslation[0] - px) > 1e-4 ||
      Math.abs(view.lastPreViewTranslation[1] - py) > 1e-4 ||
      Math.abs(view.lastPreViewTranslation[2] - pz) > 1e-4)
  ) {
    reason = 'pre-view-translation';
  }

  view.pendingHistoryVersion = historyVersion;
  view.pendingPreViewTranslation[0] = px;
  view.pendingPreViewTranslation[1] = py;
  view.pendingPreViewTranslation[2] = pz;

  if (reason !== undefined) {
    resetDynamicGiViewStateHistory(view);
  }
  if (reason !== undefined || !view.hasLastHistoryVersion || !view.hasLastPreViewTranslation) {
    view.lastHistoryVersion = historyVersion;
    view.hasLastHistoryVersion = true;
    view.lastPreViewTranslation[0] = px;
    view.lastPreViewTranslation[1] = py;
    view.lastPreViewTranslation[2] = pz;
    view.hasLastPreViewTranslation = true;
  }
  return reason;
}

/** Resets all per-view temporal history and Sparse RC state without touching other views. */
export function resetDynamicGiViewStateHistory(view: DynamicGiViewState): void {
  view.hasPrevVp = false;
  view.hasPendingFrame = false;
  view.pendingRcFinish = false;
  view.frameIndex = 0;
  view.historyValid = false;
  view.reflHistoryValid = false;
  view.prevPreExposure = view.cachedPreExposure;
  if (view.rcState !== undefined) {
    resetSparseRcState(view.rcState.state);
  }
  if (view.tvState !== undefined) {
    view.tvState.historyValid = false;
    if (view.tvState.dedicatedRc !== undefined) {
      resetSparseRcState(view.tvState.dedicatedRc.state);
    }
  }
}

/** Commits pending per-view camera/exposure matrices and Sparse RC flip after frame submission. */
export function commitDynamicGiViewStateSubmitted(view: DynamicGiViewState): boolean {
  if (!view.hasPendingFrame) return false;
  view.prevUnjitteredVp.set(view.pendingPrevVp);
  view.prevCamPos[0] = view.pendingPrevCamPos[0];
  view.prevCamPos[1] = view.pendingPrevCamPos[1];
  view.prevCamPos[2] = view.pendingPrevCamPos[2];
  view.prevPreExposure = view.cachedPreExposure;
  view.lastHistoryVersion = view.pendingHistoryVersion;
  view.hasLastHistoryVersion = true;
  view.lastPreViewTranslation[0] = view.pendingPreViewTranslation[0];
  view.lastPreViewTranslation[1] = view.pendingPreViewTranslation[1];
  view.lastPreViewTranslation[2] = view.pendingPreViewTranslation[2];
  view.hasLastPreViewTranslation = true;
  view.hasPrevVp = true;
  if (view.pendingRcFinish && view.rcState !== undefined) {
    finishSparseRcFrame(view.rcState.state);
  }
  if (view.pendingRcFinish && view.tvState !== undefined) {
    finishTranslucencyVolumeRcFrame(view.tvState);
  }
  view.frameIndex += 1;
  view.hasPendingFrame = false;
  view.pendingRcFinish = false;
  return true;
}

/** Discards uncommitted per-view frame state when a prepared frame is dropped before submission. */
export function discardDynamicGiViewStatePrepared(view: DynamicGiViewState): void {
  view.hasPendingFrame = false;
  view.pendingRcFinish = false;
  if (view.rcState !== undefined) {
    view.rcState.state.frameCompleted = false;
  }
  if (view.tvState?.dedicatedRc !== undefined) {
    view.tvState.dedicatedRc.state.frameCompleted = false;
  }
}

/**
 * Registry of per-view `DynamicGiViewState` instances keyed by `viewKey`.
 *
 * - Single-view scenes allocate exactly 1 entry (`'default'`) -> zero extra GPU memory.
 * - Multi-view scenes (stereo / split-screen / PIP) isolate temporal histories, Sparse RC
 *   clipmaps, and Translucency Volumes per view while sharing one scene-level
 *   `DynamicGiGlobalLightingTracker`.
 * - Idle views are automatically evicted after `maxIdleFrames` (default 8) via `evictUnused`.
 */
export class DynamicGiViewStateRegistry {
  private readonly views = new Map<string, DynamicGiViewState>();
  readonly sceneLightingTracker: DynamicGiGlobalLightingTracker;

  constructor(sceneLightingTracker = new DynamicGiGlobalLightingTracker()) {
    this.sceneLightingTracker = sceneLightingTracker;
  }

  get size(): number {
    return this.views.size;
  }

  get(viewKey: string): DynamicGiViewState | undefined {
    return this.views.get(viewKey);
  }

  acquire(viewKey: string, currentTick?: number): DynamicGiViewState {
    const key = viewKey.length > 0 ? viewKey : DEFAULT_DYNAMIC_GI_VIEW_KEY;
    let state = this.views.get(key);
    if (state === undefined) {
      state = createDynamicGiViewState(key, this.sceneLightingTracker, currentTick ?? 0);
      this.views.set(key, state);
    } else if (currentTick !== undefined) {
      state.lastUsedTick = currentTick;
    }
    return state;
  }

  activeViewKeys(): readonly string[] {
    return Array.from(this.views.keys());
  }

  /**
   * Returns up to `maxViews - 1` secondary active camera origins (excluding `primaryViewKey`)
   * for multi-view Surface Cache minimum-distance evaluation (`DYNAMIC_GI_MAX_VIEWS = 4`).
   * Returns an empty array on single-view scenes with zero allocation pressure.
   */
  collectExtraCameraOrigins(
    primaryViewKey: string,
    maxViews = DYNAMIC_GI_MAX_VIEWS,
  ): readonly (readonly [number, number, number])[] {
    if (this.views.size <= 1 || maxViews <= 1) return [];
    const cap = Math.min(DYNAMIC_GI_MAX_VIEWS, Math.max(1, maxViews)) - 1;
    const out: [number, number, number][] = [];
    for (const view of this.views.values()) {
      if (view.viewKey === primaryViewKey || !view.hasPrevVp) continue;
      out.push([view.prevCamPos[0], view.prevCamPos[1], view.prevCamPos[2]]);
      if (out.length >= cap) break;
    }
    return out;
  }

  /**
   * Returns up to `maxViews - 1` secondary active view-projection matrices (excluding `primaryViewKey`)
   * for multi-view Surface Cache frustum prioritization (`DYNAMIC_GI_MAX_VIEWS = 4`).
   */
  collectExtraViewFrustums(
    primaryViewKey: string,
    maxViews = DYNAMIC_GI_MAX_VIEWS,
  ): readonly Float32Array[] {
    if (this.views.size <= 1 || maxViews <= 1) return [];
    const cap = Math.min(DYNAMIC_GI_MAX_VIEWS, Math.max(1, maxViews)) - 1;
    const out: Float32Array[] = [];
    for (const view of this.views.values()) {
      if (view.viewKey === primaryViewKey || !view.hasPrevVp) continue;
      out.push(view.prevUnjitteredVp);
      if (out.length >= cap) break;
    }
    return out;
  }

  evictUnused(
    currentTick: number,
    maxIdleFrames = DEFAULT_DYNAMIC_GI_VIEW_MAX_IDLE_FRAMES,
    onEvict?: (state: DynamicGiViewState) => void,
  ): number {
    const threshold = Math.max(1, Math.floor(maxIdleFrames));
    let evicted = 0;
    for (const [key, state] of this.views.entries()) {
      if (currentTick - state.lastUsedTick > threshold) {
        this.views.delete(key);
        onEvict?.(state);
        evicted += 1;
      }
    }
    return evicted;
  }

  resetAll(onReset?: (state: DynamicGiViewState) => void): void {
    this.sceneLightingTracker.reset();
    for (const state of this.views.values()) {
      resetDynamicGiViewStateHistory(state);
      onReset?.(state);
    }
  }

  disposeAll(onEvict?: (state: DynamicGiViewState) => void): void {
    for (const state of this.views.values()) {
      onEvict?.(state);
    }
    this.views.clear();
    this.sceneLightingTracker.reset();
  }
}
