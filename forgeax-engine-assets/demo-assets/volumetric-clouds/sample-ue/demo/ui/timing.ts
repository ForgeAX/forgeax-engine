import { subscribeBrowserFrameCompleted } from '@forgeax/engine/app';
import {
  type GpuPassTimingFrame,
  type GpuPassTimingObservation,
  summarizeSkyGpuPassTiming,
} from '@forgeax/engine/render';

export interface LiveGpuTelemetry {
  readonly fps: number | null;
  readonly frameMs: number | null;
  readonly completedFrames: number;
  readonly frameId: number | null;
  /** Sum of timed passes, not elapsed wall time or the full frame envelope. */
  readonly gpuMs: number | null;
  readonly mainCloudMs: number | null;
  readonly cloudTotalMs: number | null;
  readonly skyTotalMs: number | null;
  readonly groups?: ReturnType<typeof summarizeSkyGpuPassTiming>;
  readonly passes: ReadonlyArray<{ readonly label: string; readonly ms: number }>;
  readonly status: string;
  readonly reason?: string;
}

type Timing = Omit<LiveGpuTelemetry, 'fps' | 'frameMs' | 'completedFrames'>;

function unavailable(status: string, reason?: string): Timing {
  return {
    status,
    reason,
    frameId: null,
    gpuMs: null,
    mainCloudMs: null,
    cloudTotalMs: null,
    skyTotalMs: null,
    passes: [],
  };
}

function measure(frame: GpuPassTimingFrame, partialReason?: string): Timing {
  if (!Number.isFinite(frame.timestampPeriodNanoseconds) || frame.timestampPeriodNanoseconds <= 0) {
    return unavailable('invalid', 'timestamp-period-unavailable');
  }
  if (
    !frame.executedPassCount ||
    frame.passes.length + frame.droppedPassCount !== frame.executedPassCount
  ) {
    return unavailable('invalid', 'inconsistent-pass-count');
  }

  const issues = new Set<string>();
  const passes = [];
  for (const p of frame.passes) {
    if (p.status === 'unmeasured') {
      issues.add(`${p.reason.code} · ${p.passName}`);
    } else if (p.durationNanoseconds === 0) {
      issues.add(`timestamp-resolution · ${p.passName}`);
    } else if (!Number.isFinite(p.durationNanoseconds) || p.durationNanoseconds < 0) {
      return unavailable('invalid', `invalid-duration · ${p.passName}`);
    } else {
      passes.push({ label: p.passName, ms: p.durationNanoseconds / 1e6 });
    }
  }
  if (partialReason && ![...issues].some((reason) => reason.startsWith(partialReason)))
    issues.add(partialReason);
  if (frame.droppedPassCount) issues.add(`丢失 ${frame.droppedPassCount} 项`);
  if (frame.measuredPassCount !== frame.executedPassCount && !issues.size) {
    return unavailable('invalid', 'inconsistent-measurement-count');
  }

  // A failed pass in another group does not invalidate a complete cloud interval.
  // Keep all entries, including failures, for the engine's union and completeness checks.
  const groups = summarizeSkyGpuPassTiming(frame);
  const ms = (group: typeof groups.cloud) => (group.status === 'ready' ? group.milliseconds : null);
  const sum = frame.measuredPassNanoseconds;
  return {
    status: issues.size ? 'partial' : 'complete',
    reason: issues.size ? [...issues].join('\n') : undefined,
    frameId: frame.frameId,
    gpuMs: !issues.size && Number.isFinite(sum) && sum > 0 ? sum / 1e6 : null,
    mainCloudMs: ms(groups.mainCloud),
    cloudTotalMs: ms(groups.cloud),
    skyTotalMs: ms(groups.completeSky),
    groups,
    passes,
  };
}

export function monitorFrames(
  canvas: HTMLCanvasElement,
  refresh: (sample: LiveGpuTelemetry) => void,
) {
  let timing = unavailable('pending');
  let frameMs: number | null = null;
  let completedFrames = 0;
  let lastCompletedAt = 0;
  let lastRefreshAt = -Infinity;
  function read(): LiveGpuTelemetry {
    return { ...timing, completedFrames, frameMs, fps: frameMs ? 1000 / frameMs : null };
  }

  // Only the engine realm owns the renderer and the presentation receipt.
  function receive(t: GpuPassTimingObservation | undefined, reason?: string) {
    if (!t) timing = unavailable(reason ? 'unavailable' : 'pending', reason);
    else if (t.status === 'failed') timing = unavailable(t.status, t.error.code);
    else if (t.status === 'unavailable') timing = unavailable(t.status, t.reason.code);
    else timing = measure(t.frame, t.status === 'partial' ? t.reason.code : undefined);
  }

  const stopCompleted = subscribeBrowserFrameCompleted(canvas, (frame) => {
    if (frame.presentation !== 'ready') return;
    const now = performance.now();
    if (lastCompletedAt && now > lastCompletedAt) {
      const interval = now - lastCompletedAt;
      frameMs = frameMs === null ? interval : frameMs + (interval - frameMs) * 0.12;
    }
    lastCompletedAt = now;
    completedFrames++;
    if (now - lastRefreshAt >= 250) {
      lastRefreshAt = now;
      refresh(read());
    }
  });

  return {
    read,
    receive,
    invalidate() {
      timing = unavailable('pending');
    },
    dispose: stopCompleted,
  };
}

export function timingText(tel: LiveGpuTelemetry) {
  const lines = [tel.status + (tel.frameId === null ? '' : ` · #${tel.frameId}`)];
  if (tel.reason) lines.push(tel.reason);
  if (tel.groups) {
    const g = tel.groups;
    const add = (label: string, group: typeof g.cloud) => {
      if (group.status === 'ready') lines.push(`${label}  ${group.milliseconds.toFixed(3)} ms`);
    };
    lines.push(`GPU 整帧 — ${tel.status === 'partial' ? '计时不完整' : '未提供帧区间'}`);
    if (tel.gpuMs !== null) lines.push(`Pass Σ（含重叠） ${tel.gpuMs.toFixed(3)} ms`);
    add('云 · 主三项', g.mainCloud);
    add('云 · 全管线', g.cloud);
    add('云 · 深度', g.cloudDepth);
    add('云 · 阴影', g.cloudShadow);
    add('云 · SkyAO', g.cloudSkyAO);
    add('天光捕获', g.skyCapture);
    add('体积雾', g.volumetricFog);
    add('天空合计', g.completeSky);
  }
  return lines.join('\n');
}
