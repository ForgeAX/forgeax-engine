// View.PreExposure uses the last valid submitted GPU eye adaptation value without stalling.
// Keeps SceneColor centered around display middle gray (~0.18) so FP16 scene color, DynamicGi Screen
// Probes, and post-processing avoid binary16 subnormal precision loss in dark interiors while
// canceling algebraically in AutoExposure (OneOverPreExposure) and Grade/Tonemap.

import { TONEMAP_SHADER_MODE } from '@forgeax/engine-shader';
import type {
  KernelStandardFrameInput,
  KernelStandardPipelineFrame,
} from '@forgeax/engine-shader/kernel-frame';
import type { KernelOwnedAssetApi } from '../contract.js';
import type { KernelRenderFeature } from '../graph/types.js';
import type { BufferId } from '../handles.js';

export interface ResolvedFramePreExposure {
  readonly preExposure: number;
  readonly oneOverPreExposure: number;
  readonly prevPreExposure: number;
  readonly prevSceneColorPreExposureCorrection: number;
}

const NEUTRAL_PRE_EXPOSURE: ResolvedFramePreExposure = {
  preExposure: 1.0,
  oneOverPreExposure: 1.0,
  prevPreExposure: 1.0,
  prevSceneColorPreExposureCorrection: 1.0,
};

function validPreExposure(value: number): number {
  // FViewInfo::UpdatePreExposure only clamps the scene tint, never the eye-adaptation
  // gain. Both values travel as f32 uniforms and must survive reciprocation.
  const gain = Math.fround(value);
  return gain > 0 && Number.isFinite(gain) && Number.isFinite(Math.fround(1 / gain)) ? gain : 1;
}

function findActiveAutoExposureSource(
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
): NonNullable<KernelRenderFeature<KernelStandardPipelineFrame>['autoExposureSource']> | undefined {
  for (let i = 0; i < features.length; i++) {
    const f = features[i];
    if (f !== undefined && f.enabled !== false && f.autoExposureSource !== undefined) {
      return f.autoExposureSource;
    }
  }
  return undefined;
}

function resolveManualExposure(camera: KernelStandardFrameInput['camera']): number {
  const raw =
    camera.tonemap === 'none' ? (camera.preExposureHint ?? 1.0) : (camera.exposure ?? 1.0);
  return Number.isFinite(raw) && raw > 0 ? raw : 1.0;
}

function resolveTargetPreExposure(
  input: Omit<KernelStandardFrameInput, 'objects'>,
  directTargetOutput: boolean,
  isAuto: boolean,
  aeGain: number,
): { readonly target: number; readonly trackAeReadback: boolean } {
  if (directTargetOutput || input.hdrReadbackTicketId !== undefined) {
    return { target: 1.0, trackAeReadback: false };
  }
  if (isAuto) {
    return {
      target: validPreExposure(aeGain * resolveManualExposure(input.camera)),
      trackAeReadback: true,
    };
  }
  if (input.camera.tonemap === 'none' && input.camera.preExposureHint === undefined) {
    return { target: 1.0, trackAeReadback: false };
  }
  return { target: validPreExposure(resolveManualExposure(input.camera)), trackAeReadback: false };
}

export class StandardPreExposureController {
  private current: ResolvedFramePreExposure = NEUTRAL_PRE_EXPOSURE;
  private prevSubmittedPreExposure = 1.0;
  private pendingPreExposure = 1.0;
  private pendingReady = false;
  private pendingViewKey = 'default';
  private pendingHistoryVersion = 0;
  private pendingWidth = 0;
  private pendingHeight = 0;
  private hasSubmitted = false;
  private lastViewKey = 'default';
  private lastHistoryVersion = 0;
  private lastWidth = 0;
  private lastHeight = 0;
  private lastAeReadbackExposure = 1.0;
  private hasAeReadbackExposure = false;
  private pendingAeTicket = 0;
  private ticketViewKey = '';
  private ticketHistoryVersion = 0;
  private lastAeViewKey = '';
  private lastAeHistoryVersion = 0;
  private pendingAeSource:
    | NonNullable<KernelRenderFeature<KernelStandardPipelineFrame>['autoExposureSource']>
    | undefined;

  getCurrent(): ResolvedFramePreExposure {
    return this.current;
  }

  private pollPendingAeReadback(assets: KernelOwnedAssetApi): void {
    if (this.pendingAeTicket === 0 || typeof assets.pollReadBuffer !== 'function') return;
    const bytes = assets.pollReadBuffer(this.pendingAeTicket);
    if (bytes === undefined) return; // Still in flight on GPU; do not stall.
    this.pendingAeTicket = 0;
    if (bytes.byteLength >= 8) {
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const adaptedExposure = view.getFloat32(0, true);
      const validFlag = view.getFloat32(4, true);
      if (validFlag > 0.5 && Number.isFinite(adaptedExposure) && adaptedExposure > 0) {
        this.lastAeReadbackExposure = adaptedExposure;
        this.lastAeViewKey = this.ticketViewKey;
        this.lastAeHistoryVersion = this.ticketHistoryVersion;
        this.hasAeReadbackExposure = true;
      } else {
        this.hasAeReadbackExposure = false;
      }
    }
  }

  private shouldResetHistory(
    input: Omit<KernelStandardFrameInput, 'objects'>,
    viewKey: string,
    histVer: number,
    w: number,
    h: number,
  ): boolean {
    if (!this.hasSubmitted || input.camera.skipTemporal === true || input.compositeOnly === true) {
      return true;
    }
    return (
      viewKey !== this.lastViewKey ||
      histVer !== this.lastHistoryVersion ||
      w !== this.lastWidth ||
      h !== this.lastHeight
    );
  }

  prepareFrame(
    assets: KernelOwnedAssetApi,
    input: Omit<KernelStandardFrameInput, 'objects'>,
    directTargetOutput: boolean,
    activeFeatures: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
    width: number,
    height: number,
  ): ResolvedFramePreExposure {
    this.pollPendingAeReadback(assets);
    const aeSource = findActiveAutoExposureSource(activeFeatures);
    const aeMode = aeSource?.getMode(input.camera.autoExposure?.mode) ?? 'manual';
    const isAuto = aeSource !== undefined && aeMode !== 'manual';
    const viewKey = input.camera.viewHistoryKey ?? 'default';
    const histVer = input.camera.historyVersion ?? 0;
    const aeGain =
      this.hasAeReadbackExposure &&
      this.lastAeViewKey === viewKey &&
      this.lastAeHistoryVersion === histVer
        ? this.lastAeReadbackExposure
        : 1.0;
    const { target, trackAeReadback } = resolveTargetPreExposure(
      input,
      directTargetOutput,
      isAuto,
      aeGain,
    );

    const w = Math.max(1, width | 0);
    const h = Math.max(1, height | 0);
    const reset = this.shouldResetHistory(input, viewKey, histVer, w, h);
    const prev = reset ? target : this.prevSubmittedPreExposure;
    const corr = prev > 0 ? target / prev : 1.0;

    const canCommit = input.compositeOnly !== true && input.camera.skipTemporal !== true;
    this.pendingAeSource = trackAeReadback && canCommit ? aeSource : undefined;
    this.pendingReady = canCommit;
    if (canCommit) {
      this.pendingPreExposure = target;
      this.pendingViewKey = viewKey;
      this.pendingHistoryVersion = histVer;
      this.pendingWidth = w;
      this.pendingHeight = h;
    }

    this.current = {
      preExposure: target,
      oneOverPreExposure: 1.0 / target,
      prevPreExposure: prev,
      prevSceneColorPreExposureCorrection: corr,
    };
    return this.current;
  }

  commitSubmitted(assets: KernelOwnedAssetApi): void {
    if (this.pendingReady) {
      this.pendingReady = false;
      this.prevSubmittedPreExposure = this.pendingPreExposure;
      this.lastViewKey = this.pendingViewKey;
      this.lastHistoryVersion = this.pendingHistoryVersion;
      this.lastWidth = this.pendingWidth;
      this.lastHeight = this.pendingHeight;
      this.hasSubmitted = true;
    }
    const aeSource = this.pendingAeSource;
    this.pendingAeSource = undefined;
    if (
      aeSource !== undefined &&
      this.pendingAeTicket === 0 &&
      typeof assets.beginReadBuffer === 'function'
    ) {
      const bufId: BufferId = aeSource.getReadStateBuffer();
      if (bufId !== 0) {
        const ticket = assets.beginReadBuffer(bufId, 16);
        if (ticket !== undefined && ticket > 0) {
          this.pendingAeTicket = ticket;
          this.ticketViewKey = this.lastViewKey;
          this.ticketHistoryVersion = this.lastHistoryVersion;
        }
      }
    }
  }

  discardSubmitted(): void {
    this.pendingReady = false;
    this.pendingAeSource = undefined;
  }

  reset(): void {
    this.current = NEUTRAL_PRE_EXPOSURE;
    this.prevSubmittedPreExposure = 1.0;
    this.pendingPreExposure = 1.0;
    this.pendingReady = false;
    this.hasSubmitted = false;
    this.lastAeReadbackExposure = 1.0;
    this.hasAeReadbackExposure = false;
    this.pendingAeTicket = 0;
    this.pendingAeSource = undefined;
  }
}

export function resolveViewUniformExposure(
  directTargetOutput: boolean,
  directModePlusOne: number,
  cameraExposure: number | undefined,
  preExposure: number,
): number {
  if (!directTargetOutput) return preExposure;
  return directModePlusOne !== TONEMAP_SHADER_MODE.none + 1 ? (cameraExposure ?? 1.0) : 1.0;
}

export function resolveBackgroundPassExposure(
  directModePlusOne: number,
  directExposure: number,
  preExposure: number,
): number {
  return directModePlusOne > 0 ? directExposure : preExposure;
}
