import type { Platform } from '@forgeax/engine-platform';

interface Submission {
  readonly frameId: number;
  readonly deviceGeneration: number;
}

interface Completion extends Submission {
  readonly worldIdentity?: string;
  readonly presentation: string;
}

const FRAME_LIMIT = 600;
const IN_FLIGHT = 4;

function statistics(values: number[]) {
  if (!values.length) return { count: 0, mean: null, p50: null, p95: null, p99: null, max: null };
  values.sort((a, b) => a - b);
  const percentile = (fraction: number) => values[Math.floor((values.length - 1) * fraction)];
  return {
    count: values.length,
    mean: values.reduce((sum, value) => sum + value, 0) / values.length,
    p50: percentile(0.5),
    p95: percentile(0.95),
    p99: percentile(0.99),
    max: values[values.length - 1],
  };
}

/** Only diagnostic builds create this observer. Platform.now owns device clock normalization. */
export function createWechatFrameTrace(platform: Pick<Platform, 'now'>, generation: number) {
  const now = () => platform.now().unwrap();
  let sequence = 0;
  let captureId: string | undefined;
  let startedAtMs = 0;
  let finishedAtMs: number | null = null;
  let droppedCount = 0;
  const submitted: (Submission & { at: number })[] = [];
  const times: number[] = [];
  const latencies: number[] = [];
  const worlds = new Set<string>();
  const devices = new Set<number>();
  let readyCount = 0;

  function state() {
    if (captureId === undefined) return { status: 'not-started' } as const;
    const last = times[times.length - 1];
    const elapsedMs = last === undefined ? null : last - (times[0] ?? last);
    const completionSilenceMs = (finishedAtMs ?? now()) - (last ?? startedAtMs);
    const complete = times.length === FRAME_LIMIT;
    const status =
      finishedAtMs === null
        ? completionSilenceMs > 1000
          ? 'stalled'
          : 'capturing'
        : complete
          ? 'complete'
          : 'incomplete';
    const completedFps =
      elapsedMs !== null && elapsedMs > 0 ? ((times.length - 1) * 1000) / elapsedMs : null;
    return {
      status,
      captureId,
      frameLimit: FRAME_LIMIT,
      sampleCount: times.length,
      droppedCount,
      readyCount,
      startedAtMs,
      finishedAtMs,
      elapsedMs,
      completionSilenceMs,
      stopReason: status === 'incomplete' ? 'operator' : null,
      completedFps,
      readyFps: readyCount === times.length ? completedFps : null,
      frameIntervalMs: statistics(times.slice(1).map((time, i) => time - (times[i] ?? time))),
      submitToCompletionMs: statistics(latencies.slice()),
      worldIdentities: [...worlds],
      deviceGenerations: [...devices],
      submissionMatchCount: latencies.length,
    };
  }

  return {
    state,
    start() {
      if (captureId !== undefined && finishedAtMs === null)
        return { ok: false, error: 'capture-active', captureId };
      startedAtMs = now();
      captureId = `${generation}-receipt-${++sequence}`;
      finishedAtMs = null;
      submitted.length = 0;
      times.length = 0;
      latencies.length = 0;
      droppedCount = 0;
      readyCount = 0;
      worlds.clear();
      devices.clear();
      return {
        ok: true,
        captureId,
        frameLimit: FRAME_LIMIT,
        clock: 'platform.now',
        unit: 'milliseconds',
      };
    },
    stop() {
      if (captureId === undefined || finishedAtMs !== null)
        return { ok: false, error: 'capture-not-active', state: state() };
      finishedAtMs = now();
      return { ok: true, state: state() };
    },
    submitted({ frameId, deviceGeneration }: Submission) {
      if (captureId === undefined || finishedAtMs !== null) return;
      if (submitted.length === IN_FLIGHT) {
        submitted.shift();
        droppedCount++;
      }
      submitted.push({ frameId, deviceGeneration, at: now() });
    },
    completed(detail: Completion) {
      if (captureId === undefined || finishedAtMs !== null) return;
      const time = now();
      const index = submitted.findIndex(
        (s) => s.frameId === detail.frameId && s.deviceGeneration === detail.deviceGeneration,
      );
      if (index !== -1) {
        const match = submitted.splice(index, 1)[0];
        if (match) latencies.push(time - match.at);
      }
      times.push(time);
      if (detail.worldIdentity) worlds.add(detail.worldIdentity);
      devices.add(detail.deviceGeneration);
      if (detail.presentation === 'ready') readyCount++;
      if (times.length === FRAME_LIMIT) finishedAtMs = time;
    },
  };
}
