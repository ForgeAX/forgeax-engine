import type { BrowserFrameCompleted, BrowserFrameSubmitted } from '@forgeax/engine/app';
import type {
  GpuPassTimingFrame,
  GpuPassTimingObservation,
  Renderer,
} from '@forgeax/engine/render';

export type FrameIdentity = Pick<
  BrowserFrameCompleted,
  'frameId' | 'deviceGeneration' | 'worldIdentity' | 'presentation'
>;

export interface ReadyTimingFrame {
  readonly frameId: number;
  readonly deviceGeneration: number;
  readonly worldIdentity: string | null;
}

export interface TimingSourceFrame extends ReadyTimingFrame {
  readonly graphGeneration: number | null;
}

interface FrameEpoch {
  readonly deviceGeneration: number;
  readonly worldIdentity: string | null;
}

interface ReceiptTiming extends TimingSourceFrame {
  readonly observation: GpuPassTimingObservation | null;
  readonly reason: string | null;
}

export type MissingTimingStatus = 'warming-up' | 'no-data' | 'unavailable' | 'failed';
export type TimingInvalidation = 'epoch-changed' | 'renderer-not-alive';

const SAMPLE_INTERVAL_MS = 500;
const LF_P95_MINIMUM_SAMPLES = 5;
const TIMING_WINDOW_CAPACITY = 60;

const LF_BAKE_PASS_NAMES: ReadonlySet<string> = new Set([
  'light-function-atlas-bake',
  'rt2d-ripple',
]);

const LF_LIGHTING_CONSUMER_PASS_NAMES: ReadonlySet<string> = new Set([
  'lighting',
  'forward',
  'main',
  'main-unfogged',
  'transparent',
]);

export function isLightFunctionPassName(passName: string): boolean {
  return (
    passName === 'light-function-atlas-bake' ||
    passName === 'light-function-atlas-debug-pip' ||
    passName === 'rt2d-ripple' ||
    passName.startsWith('light-function-screen-')
  );
}

export function isLightFunctionConsumerPassName(passName: string): boolean {
  return (
    LF_LIGHTING_CONSUMER_PASS_NAMES.has(passName) ||
    passName === 'standard-deferred-lighting' ||
    passName.startsWith('standard-deferred-lighting-lf-')
  );
}

/** Tracks completed frame count and measured FPS over 500ms windows (aligned with vc-ue5). */
export function completedFrameStats() {
  let last: FrameIdentity | undefined;
  const retiredWorlds = new Set<string | undefined>();
  let count = 0;
  let start = 0;
  let startCount = 0;
  let fps: number | undefined;
  return {
    accept(frame: FrameIdentity, now: number) {
      if (
        frame.presentation !== 'ready' ||
        !Number.isFinite(now) ||
        retiredWorlds.has(frame.worldIdentity)
      ) {
        return;
      }
      const sameWorld = last?.worldIdentity === frame.worldIdentity;
      if (last && !sameWorld) retiredWorlds.add(last.worldIdentity);
      if (
        last &&
        sameWorld &&
        (frame.deviceGeneration < last.deviceGeneration ||
          (frame.deviceGeneration === last.deviceGeneration && frame.frameId <= last.frameId))
      ) {
        return;
      }
      if (!last || !sameWorld || frame.deviceGeneration !== last.deviceGeneration) {
        count = 0;
        start = now;
        startCount = 1;
        fps = undefined;
      }
      last = frame;
      count += 1;
      const elapsed = now - start;
      if (elapsed >= 500) {
        fps = ((count - startCount) * 1000) / elapsed;
        start = now;
        startCount = count;
      }
      return { count, fps };
    },
  };
}

/** Time from the earliest measured pass start to the latest measured pass end. */
function gpuFrameMilliseconds(frame: GpuPassTimingFrame): {
  readonly milliseconds: number | null;
  readonly partial: boolean;
} {
  if (frame.executedPassCount === 0 || frame.measuredPassCount === 0) {
    return { milliseconds: null, partial: false };
  }
  let first: bigint | undefined;
  let last: bigint | undefined;
  for (const pass of frame.passes) {
    if (pass.status !== 'measured') continue;
    const start = BigInt(pass.beginningTick);
    const end = BigInt(pass.endTick);
    if (first === undefined || start < first) first = start;
    if (last === undefined || end > last) last = end;
  }
  if (first === undefined || last === undefined || last < first) {
    return { milliseconds: null, partial: false };
  }
  const partial =
    frame.droppedPassCount !== 0 || frame.measuredPassCount !== frame.executedPassCount;
  return {
    milliseconds: (Number(last - first) * frame.timestampPeriodNanoseconds) / 1e6,
    partial,
  };
}

/** Union of measured GPU intervals for a named pass subset. */
function summarizePassSubsetGpu(
  frame: GpuPassTimingFrame,
  matcher: (passName: string) => boolean,
  emptyReason: string,
  allowZeroWhenAbsent: boolean,
): {
  readonly status: 'ready' | 'unavailable';
  readonly milliseconds: number | null;
  readonly passCount: number;
  readonly matchedNames: readonly string[];
  readonly reason: string | null;
} {
  const intervals: [bigint, bigint][] = [];
  const matchedNames: string[] = [];
  for (const pass of frame.passes) {
    if (!matcher(pass.passName)) continue;
    matchedNames.push(pass.passName);
    if (pass.status !== 'measured') {
      return {
        status: 'unavailable',
        milliseconds: null,
        passCount: matchedNames.length,
        matchedNames,
        reason: pass.reason.code,
      };
    }
    const start = BigInt(pass.beginningTick);
    const end = BigInt(pass.endTick);
    if (end >= start) intervals.push([start, end]);
  }
  if (matchedNames.length === 0) {
    return allowZeroWhenAbsent
      ? {
          status: 'ready',
          milliseconds: 0,
          passCount: 0,
          matchedNames,
          reason: emptyReason,
        }
      : {
          status: 'unavailable',
          milliseconds: null,
          passCount: 0,
          matchedNames,
          reason: emptyReason,
        };
  }
  intervals.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  let mergedTicks = 0n;
  let curStart = intervals[0]![0];
  let curEnd = intervals[0]![1];
  for (let i = 1; i < intervals.length; i += 1) {
    const [nextStart, nextEnd] = intervals[i]!;
    if (nextStart <= curEnd) {
      if (nextEnd > curEnd) curEnd = nextEnd;
    } else {
      mergedTicks += curEnd - curStart;
      curStart = nextStart;
      curEnd = nextEnd;
    }
  }
  mergedTicks += curEnd - curStart;
  return {
    status: 'ready',
    milliseconds: (Number(mergedTicks) * frame.timestampPeriodNanoseconds) / 1e6,
    passCount: matchedNames.length,
    matchedNames,
    reason: null,
  };
}

/** Union of measured GPU intervals for Light Function bake & screen-space evaluation passes. */
function summarizeLfBakeGpu(frame: GpuPassTimingFrame) {
  return summarizePassSubsetGpu(
    frame,
    (name) => LF_BAKE_PASS_NAMES.has(name) || name.startsWith('light-function-screen-'),
    '本帧无光函数图集烘焙 Pass',
    true,
  );
}

/** Union of measured GPU intervals for lighting consumer passes sampling Light Function Atlas / Path A mask. */
function summarizeLfLightingGpu(frame: GpuPassTimingFrame) {
  return summarizePassSubsetGpu(
    frame,
    isLightFunctionConsumerPassName,
    '本帧未匹配到光函数光照消费 Pass',
    false,
  );
}

function sameEpoch(left: FrameEpoch, right: FrameEpoch): boolean {
  return (
    left.deviceGeneration === right.deviceGeneration && left.worldIdentity === right.worldIdentity
  );
}

function matchesCompletion(source: ReadyTimingFrame, completed: ReadyTimingFrame | null): boolean {
  return completed !== null && sameEpoch(source, completed) && source.frameId <= completed.frameId;
}

interface MissingTiming {
  readonly status: MissingTimingStatus;
  readonly reason: string;
}

function missingTiming(
  matching: ReceiptTiming | null,
  renderer: Renderer | undefined,
  alive: boolean,
  hasCompletion: boolean,
): MissingTiming {
  const observation = matching?.observation;
  const status: MissingTimingStatus = !alive
    ? 'unavailable'
    : matching?.reason || observation?.status === 'failed'
      ? 'failed'
      : observation?.status === 'unavailable'
        ? 'unavailable'
        : hasCompletion
          ? 'no-data'
          : 'warming-up';
  const reason =
    matching?.reason ??
    (observation?.status === 'failed'
      ? observation.error.code
      : observation?.status === 'unavailable'
        ? observation.reason.code
        : !renderer
          ? 'presentation-host-without-renderer'
          : !alive
            ? 'renderer-not-alive'
            : hasCompletion
              ? 'waiting-for-timing-observation'
              : 'waiting-for-ready-frame');
  return { status, reason };
}

function frameTimingStatus(
  milliseconds: number | null,
  observation: GpuPassTimingObservation | null | undefined,
  missing: MissingTiming,
) {
  if (milliseconds !== null) return { status: 'ready' as const, reason: null };
  if (observation?.status === 'partial') {
    return { status: 'unavailable' as const, reason: observation.reason.code };
  }
  if (observation?.status === 'complete') {
    return { status: 'unavailable' as const, reason: 'no-complete-pass-coverage' };
  }
  return missing;
}

function projectPassSubset(
  summary: ReturnType<typeof summarizePassSubsetGpu> | null,
  missing: MissingTiming,
) {
  return {
    status: summary?.status ?? missing.status,
    reason: summary?.reason ?? missing.reason,
    milliseconds: summary?.milliseconds ?? null,
    passCount: summary?.passCount ?? 0,
    matchedNames: summary?.matchedNames ?? [],
  };
}

export type CourtyardGpuTimingEvidence = ReturnType<
  ReturnType<typeof observeCourtyardGpuTiming>['read']
>;

export function observeCourtyardGpuTiming(
  renderer: Renderer | undefined,
  now = () => performance.now(),
  onInvalidated?: (reason: TimingInvalidation) => void,
) {
  let epoch: FrameEpoch | null = null;
  const retiredWorlds = new Set<string | null>();
  let raw: ReceiptTiming | null = null;
  let staged: ReceiptTiming | null = null;
  let pending: TimingSourceFrame | null = null;
  let lastRequestedFrame = -1;
  let at = -Infinity;
  let active = true;

  const gpuSamples: number[] = [];
  let frameGpuMs: number | null = null;
  let frameGpuPartial = false;
  let p50GpuMs: number | null = null;

  let lfSummary: ReturnType<typeof summarizeLfBakeGpu> | null = null;
  let lfLightingSummary: ReturnType<typeof summarizeLfLightingGpu> | null = null;
  const lfSamples: { frameId: number; milliseconds: number }[] = [];
  let lfP95Ms: number | null = null;
  let consecutiveExhausted = 0;

  const clear = () => {
    raw = staged = pending = lfSummary = lfLightingSummary = null;
    at = -Infinity;
    lastRequestedFrame = -1;
    consecutiveExhausted = 0;
    gpuSamples.length = 0;
    frameGpuMs = p50GpuMs = null;
    frameGpuPartial = false;
    lfSamples.length = 0;
    lfP95Ms = null;
  };

  const acceptEpoch = (worldIdentity: string | null, deviceGeneration: number) => {
    if (retiredWorlds.has(worldIdentity)) return false;
    if (epoch?.worldIdentity === worldIdentity) {
      if (deviceGeneration === epoch.deviceGeneration) return true;
      if (deviceGeneration < epoch.deviceGeneration) return false;
    } else if (epoch) {
      retiredWorlds.add(epoch.worldIdentity);
    }
    const replaced = epoch !== null;
    clear();
    epoch = { worldIdentity, deviceGeneration };
    if (replaced) onInvalidated?.('epoch-changed');
    return true;
  };

  const unsubscribe = renderer?.subscribe((event) => {
    if (event.kind === 'state-changed' && event.current !== 'alive') {
      clear();
      onInvalidated?.('renderer-not-alive');
    }
  });

  const acceptTiming = (accepted: ReceiptTiming) => {
    if (raw?.graphGeneration !== accepted.graphGeneration) {
      gpuSamples.length = 0;
      lfSamples.length = 0;
      lfP95Ms = null;
    }
    raw = accepted;
    staged = null;
    const timed = accepted.observation;
    const measuredFrame =
      timed && 'frame' in timed ? gpuFrameMilliseconds(timed.frame) : { milliseconds: null, partial: false };
    frameGpuMs = measuredFrame.milliseconds;
    frameGpuPartial = measuredFrame.partial;
    if (frameGpuMs !== null) {
      gpuSamples.push(frameGpuMs);
      if (gpuSamples.length > TIMING_WINDOW_CAPACITY) gpuSamples.shift();
      const ordered = gpuSamples.slice().sort((a, b) => a - b);
      const middle = Math.floor(ordered.length / 2);
      p50GpuMs =
        ordered.length % 2
          ? ordered[middle]!
          : (ordered[middle - 1]! + ordered[middle]!) / 2;
    } else {
      gpuSamples.length = 0;
      p50GpuMs = null;
    }

    lfSummary = timed && 'frame' in timed ? summarizeLfBakeGpu(timed.frame) : null;
    lfLightingSummary = timed && 'frame' in timed ? summarizeLfLightingGpu(timed.frame) : null;
    if (lfSummary?.status === 'ready' && lfSummary.milliseconds !== null) {
      lfSamples.push({ frameId: accepted.frameId, milliseconds: lfSummary.milliseconds });
      if (lfSamples.length > TIMING_WINDOW_CAPACITY) lfSamples.shift();
      if (lfSamples.length >= LF_P95_MINIMUM_SAMPLES) {
        const ordered = lfSamples.map((s) => s.milliseconds).sort((a, b) => a - b);
        lfP95Ms = ordered[Math.ceil(0.95 * ordered.length) - 1] ?? null;
      }
    } else {
      lfSamples.length = 0;
      lfP95Ms = null;
    }
  };

  const projectFrameTiming = (matching: ReceiptTiming | null, missing: MissingTiming) => {
    const milliseconds = matching ? frameGpuMs : null;
    return {
      ...frameTimingStatus(milliseconds, matching?.observation, missing),
      partial: matching ? frameGpuPartial : false,
      milliseconds,
      p50Milliseconds: matching ? p50GpuMs : null,
      sampleCount: matching ? gpuSamples.length : 0,
    };
  };

  const projectLfBake = (matching: ReceiptTiming | null, missing: MissingTiming) => {
    const summary = projectPassSubset(matching ? lfSummary : null, missing);
    const p95Milliseconds = matching ? lfP95Ms : null;
    const p95Status =
      summary.status !== 'ready'
        ? summary.status
        : p95Milliseconds !== null
          ? ('ready' as const)
          : ('warming-up' as const);
    return {
      ...summary,
      p95Status,
      p95Milliseconds,
      sampleCount: matching ? lfSamples.length : 0,
      minimumSamples: LF_P95_MINIMUM_SAMPLES,
      firstFrameId: matching ? (lfSamples[0]?.frameId ?? null) : null,
    };
  };

  return {
    submit(event: BrowserFrameSubmitted) {
      const { receipt, worldIdentity, deviceGeneration, frameId } = event;
      if (
        !active ||
        !renderer ||
        worldIdentity === undefined ||
        renderer.state() !== 'alive' ||
        !acceptEpoch(worldIdentity, deviceGeneration) ||
        receipt?.presentation !== 'ready' ||
        receipt.frameId !== frameId ||
        receipt.deviceGeneration !== deviceGeneration ||
        event.graphGeneration !== receipt.graphGeneration ||
        pending ||
        staged ||
        frameId <= lastRequestedFrame
      ) {
        return;
      }
      const timestamp = now();
      if (timestamp - at < SAMPLE_INTERVAL_MS) return;
      const source: TimingSourceFrame = {
        worldIdentity,
        deviceGeneration,
        frameId,
        graphGeneration: receipt.graphGeneration ?? null,
      };
      pending = source;
      lastRequestedFrame = frameId;
      at = timestamp;
      const settle = (observation: GpuPassTimingObservation | null, reason: string | null) => {
        if (pending !== source) return;
        pending = null;
        const isTransientExhausted =
          observation?.status === 'failed' &&
          observation.error.code === 'timing-in-flight-exhausted';
        if (isTransientExhausted && consecutiveExhausted < 20) {
          consecutiveExhausted += 1;
          // Retry on the very next submitted frame instead of waiting SAMPLE_INTERVAL_MS
          // or overwriting the previous valid GPU timing readout.
          at = -Infinity;
          return;
        }
        consecutiveExhausted = 0;
        if (
          active &&
          renderer.state() === 'alive' &&
          renderer.inspect({ fields: ['frame'] }).frame.deviceGeneration === deviceGeneration
        ) {
          staged = { ...source, observation, reason };
        }
      };
      void renderer
        .observe(receipt, { include: ['timings'] })
        .then((result) => {
          if (!result.ok) return settle(null, result.error.code);
          const { timings } = result.value;
          const frame = timings && 'frame' in timings ? timings.frame : undefined;
          if (
            result.value.frameId !== frameId ||
            result.value.deviceGeneration !== deviceGeneration ||
            (frame &&
              (frame.frameId !== frameId ||
                frame.deviceGeneration !== deviceGeneration ||
                frame.graphGeneration !== source.graphGeneration))
          ) {
            return settle(null, 'timing-receipt-mismatch');
          }
          settle(timings ?? null, timings ? null : 'timing-observation-missing');
        })
        .catch(() => settle(null, 'observation-failed'));
    },
    acceptCompletedEpoch(completed: ReadyTimingFrame) {
      if (active && renderer?.state() === 'alive') {
        acceptEpoch(completed.worldIdentity, completed.deviceGeneration);
      }
    },
    read(completed: ReadyTimingFrame | null) {
      const alive = renderer?.state() === 'alive';
      const currentCompletion =
        alive && completed && acceptEpoch(completed.worldIdentity, completed.deviceGeneration)
          ? completed
          : null;
      if (staged && matchesCompletion(staged, currentCompletion)) acceptTiming(staged);
      const matching = raw && matchesCompletion(raw, currentCompletion) ? raw : null;
      const missing = missingTiming(matching, renderer, alive, currentCompletion !== null);
      const sourceFrame: TimingSourceFrame | null = matching
        ? {
            frameId: matching.frameId,
            deviceGeneration: matching.deviceGeneration,
            worldIdentity: matching.worldIdentity,
            graphGeneration: matching.graphGeneration,
          }
        : null;

      return {
        sourceFrame,
        frameTiming: projectFrameTiming(matching, missing),
        lfBake: projectLfBake(matching, missing),
        lfLighting: projectPassSubset(matching ? lfLightingSummary : null, missing),
        raw: matching,
        rawStatus: matching?.observation?.status ?? missing.status,
      };
    },
    dispose() {
      active = false;
      clear();
      unsubscribe?.();
    },
  };
}
