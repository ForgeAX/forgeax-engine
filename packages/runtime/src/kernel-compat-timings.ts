// Internal GPU pass timing retention controller extracted from createKernelCompatRenderer.ts.

import type {
  FrameReceipt,
  GpuPassTimingObservation,
  GpuPassTimingRef,
  RendererOptions,
} from '@forgeax/engine-render';
import type { KernelRenderHost } from '@forgeax/engine-render/kernel';
import type { RhiCaps } from '@forgeax/engine-types/internal/rhi';
import type { KernelRuntimeRenderer } from './createKernelRenderer';
import type { createSubmissionCompletion } from './kernel-compat-helpers';
import {
  buildTimingObservationFromData,
  combineTimingParts,
  makeTimingUnavailable,
  type RetainedTimingCapture,
  type RetainedTimingPart,
  validateCompatGpuPassTimingOptions,
} from './kernel-compat-inspection';

export interface CompatTimingRetentionContext {
  readonly gpuPassTiming: RendererOptions['gpuPassTiming'];
  readonly getKernelRenderer: () => KernelRuntimeRenderer;
  readonly getHost: () => KernelRenderHost;
  readonly getState: () => string;
  readonly getDeviceGeneration: () => number;
  readonly getGraphGeneration: () => number;
}

export interface CompatTimingRetentionController {
  readonly isActive: () => boolean;
  readonly captureDisplayViewPart: () => void;
  readonly clearPendingDisplayParts: () => void;
  readonly clearAll: () => void;
  readonly retainFrame: (
    submittedFrameId: number,
    completed: ReturnType<typeof createSubmissionCompletion>,
  ) => void;
  readonly observeForReceipt: (receipt: FrameReceipt) => Promise<GpuPassTimingObservation>;
}

export function createCompatTimingRetentionController(
  ctx: CompatTimingRetentionContext,
): CompatTimingRetentionController {
  const timingConfig = validateCompatGpuPassTimingOptions(ctx.gpuPassTiming);
  const retainedTimings = new Map<number, RetainedTimingCapture>();
  let latestKnownGoodTiming: GpuPassTimingRef | undefined;
  const pendingDisplayTimingParts: RetainedTimingPart[] = [];

  const clearPendingDisplayParts = (): void => {
    for (const part of pendingDisplayTimingParts) {
      part.handle.release();
    }
    pendingDisplayTimingParts.length = 0;
  };

  const clearAll = (): void => {
    clearPendingDisplayParts();
    for (const entry of retainedTimings.values()) {
      entry.handle?.release();
      entry.handle = undefined;
    }
    retainedTimings.clear();
  };

  const resolveRetainedTimingEntry = (
    entry: RetainedTimingCapture,
  ): Promise<GpuPassTimingObservation> => {
    if (entry.resolved !== undefined) return Promise.resolve(entry.resolved);
    if (entry.resolving !== undefined) return entry.resolving;
    const handle = entry.handle;
    if (handle === undefined) {
      return Promise.resolve({
        status: 'failed',
        error: {
          code: 'timestamp-readback-failed',
          expected: 'GPU timing capture recorded for submitted frame',
          hint: 'verify the frame executed on a device with timestamp-query enabled',
          detail: { frameId: entry.frameId },
        },
        ...(latestKnownGoodTiming === undefined ? {} : { latestKnownGood: latestKnownGoodTiming }),
      });
    }
    const pending = handle.resolve().then((resolved) => {
      entry.resolving = undefined;
      entry.handle = undefined;
      if (!resolved.ok) {
        const failed: GpuPassTimingObservation = {
          status: 'failed',
          error: {
            code: 'timestamp-readback-failed',
            expected: 'GPU timing readback to succeed',
            hint: resolved.error.message,
            detail: { frameId: entry.frameId },
          },
          ...(latestKnownGoodTiming === undefined
            ? {}
            : { latestKnownGood: latestKnownGoodTiming }),
        };
        entry.resolved = failed;
        return failed;
      }
      const obs = buildTimingObservationFromData(entry, resolved.value);
      entry.resolved = obs;
      if (obs.status === 'complete' || obs.status === 'partial') {
        latestKnownGoodTiming = {
          frameId: entry.frameId,
          deviceGeneration: entry.deviceGeneration,
          graphGeneration: entry.graphGeneration,
        };
      }
      return obs;
    });
    entry.resolving = pending;
    return pending;
  };

  const isActive = (): boolean =>
    timingConfig !== undefined && timingConfig.invalidReason === undefined;

  const captureDisplayViewPart = (): void => {
    if (!isActive()) return;
    const viewHandle = ctx.getKernelRenderer().consumeLastFrameTimingHandle?.();
    if (viewHandle !== undefined) {
      pendingDisplayTimingParts.push({
        passNames:
          ctx
            .getHost()
            .inspectGraph()
            ?.passes.map((p) => p.name) ?? [],
        handle: viewHandle,
      });
    }
  };

  const retainFrame = (
    submittedFrameId: number,
    completed: ReturnType<typeof createSubmissionCompletion>,
  ): void => {
    if (timingConfig === undefined || timingConfig.invalidReason !== undefined) {
      clearPendingDisplayParts();
      return;
    }
    const kernelRenderer = ctx.getKernelRenderer();
    const finalHandle = kernelRenderer.consumeLastFrameTimingHandle?.();
    const finalPassNames =
      ctx
        .getHost()
        .inspectGraph()
        ?.passes.map((p) => p.name) ?? [];
    const parts: RetainedTimingPart[] = pendingDisplayTimingParts.splice(0);
    if (finalHandle !== undefined) {
      parts.push({ passNames: finalPassNames, handle: finalHandle });
    }
    const { passNames, handle } =
      parts.length > 0
        ? combineTimingParts(parts)
        : { passNames: finalPassNames, handle: undefined };
    const backendKind: RhiCaps['backendKind'] =
      kernelRenderer.backendKind === 'wgpu-webgl2' ? 'wgpu-webgl2' : 'webgpu';
    const capturedGeneration = ctx.getDeviceGeneration();
    const entry: RetainedTimingCapture = {
      frameId: submittedFrameId,
      deviceGeneration: capturedGeneration,
      graphGeneration: ctx.getGraphGeneration(),
      backendKind,
      passNames,
      handle,
    };
    retainedTimings.set(submittedFrameId, entry);
    if (handle !== undefined) {
      void completed.then((res) => {
        if (
          res.ok &&
          ctx.getState() === 'alive' &&
          ctx.getDeviceGeneration() === capturedGeneration &&
          entry.handle !== undefined &&
          entry.resolved === undefined
        ) {
          void resolveRetainedTimingEntry(entry);
        }
      });
    }
    while (retainedTimings.size > timingConfig.retentionFrames) {
      const oldestKey = retainedTimings.keys().next().value;
      if (oldestKey === undefined) break;
      const evicted = retainedTimings.get(oldestKey);
      evicted?.handle?.release();
      retainedTimings.delete(oldestKey);
    }
    const maxActiveHandles = Math.max(1, timingConfig.maxFramesInFlight - 1);
    let activeHandles = 0;
    for (const candidate of retainedTimings.values()) {
      if (candidate.handle !== undefined && candidate.resolved === undefined) activeHandles += 1;
    }
    if (activeHandles > maxActiveHandles) {
      for (const candidate of retainedTimings.values()) {
        if (activeHandles <= maxActiveHandles) break;
        if (
          candidate.handle !== undefined &&
          candidate.resolved === undefined &&
          candidate.resolving === undefined
        ) {
          candidate.handle.release();
          candidate.handle = undefined;
          activeHandles -= 1;
        }
      }
    }
  };

  const observeForReceipt = async (receipt: FrameReceipt): Promise<GpuPassTimingObservation> => {
    const caps = ctx.getKernelRenderer().kernelDeviceCaps;
    if (timingConfig === undefined) {
      return makeTimingUnavailable(
        'gpu-timing-not-enabled',
        'gpuPassTiming option enabled at renderer construction',
        'pass gpuPassTiming: {} when constructing the renderer',
        caps,
      );
    }
    if (timingConfig.invalidReason !== undefined) {
      return {
        status: 'unavailable',
        reason: timingConfig.invalidReason,
        capability: {
          timestampQuery: caps?.timestampQuery === true,
          timestampPeriodNanoseconds: caps?.timestampPeriodNanoseconds ?? null,
        },
      };
    }
    const period = caps?.timestampPeriodNanoseconds;
    if (
      caps?.timestampQuery !== true ||
      typeof period !== 'number' ||
      !Number.isFinite(period) ||
      period <= 0
    ) {
      return makeTimingUnavailable(
        'timestamp-query-unsupported',
        'the active device exposes timestamp-query',
        'use a backend that supports timestamp-query',
        caps,
      );
    }
    const entry = retainedTimings.get(receipt.frameId);
    if (receipt.deviceGeneration !== ctx.getDeviceGeneration()) {
      return {
        status: 'failed',
        error: {
          code: 'timing-device-generation-stale',
          expected: 'receipt from the active deviceGeneration',
          hint: 'discard timing receipts from prior device generations after recovery',
          detail: { frameId: receipt.frameId, deviceGeneration: receipt.deviceGeneration },
        },
        ...(latestKnownGoodTiming === undefined ? {} : { latestKnownGood: latestKnownGoodTiming }),
      };
    }
    if (entry === undefined) {
      return {
        status: 'failed',
        error: {
          code: 'timing-retention-expired',
          expected: 'receipt within retentionFrames window and active deviceGeneration',
          hint: 'observe frame receipts before retentionFrames newer frames are submitted',
          detail: { frameId: receipt.frameId, deviceGeneration: receipt.deviceGeneration },
        },
        ...(latestKnownGoodTiming === undefined ? {} : { latestKnownGood: latestKnownGoodTiming }),
      };
    }
    if (entry.resolved !== undefined) return entry.resolved;
    return resolveRetainedTimingEntry(entry);
  };

  return {
    isActive,
    captureDisplayViewPart,
    clearPendingDisplayParts,
    clearAll,
    retainFrame,
    observeForReceipt,
  };
}
