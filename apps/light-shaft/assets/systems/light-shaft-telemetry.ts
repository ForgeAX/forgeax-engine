import {
  FORGEAX_FRAME_COMPLETED_EVENT, subscribeBrowserFrameSubmitted,
  type BrowserFrameCompleted, type BrowserFrameSubmitted, type GameHost,
} from '@forgeax/engine/app';
import type { GpuPassTimingFrame, Renderer } from '@forgeax/engine/render';
import type {
  GpuStats, LightShaftInspection, LightShaftTelemetrySnapshot, RenderPathMode,
} from './protocol.ts';

const GPU_TIMINGS_INTERVAL_MS = 500;

function missing(status: string): GpuStats {
  return { frameId: null, status, passes: [], lightShaftMs: null, frameGpuMs: null, sharePercent: null };
}

export function summarizeLightShaftInspection(inspection: LightShaftInspection | null) {
  const occlusionPassCount = inspection?.occlusion.passNames.length ?? 0;
  const bloomPassCount = inspection?.bloom.passNames.length ?? 0;
  return {
    transientBytes: inspection?.estimatedTransientBytes ?? 0,
    passCount: occlusionPassCount + bloomPassCount,
    occlusionPassCount,
    bloomPassCount,
    activeLightCount: inspection?.bloom.activeLightCount ?? 0,
  };
}

export function summarizeGpu(frame: GpuPassTimingFrame): GpuStats {
  const partial = frame.droppedPassCount > 0 || frame.executedPassCount !== frame.measuredPassCount;
  const stats = missing(partial ? 'partial' : 'complete');
  stats.frameId = frame.frameId;
  const ms = (ticks: bigint) => Number(ticks) * frame.timestampPeriodNanoseconds / 1e6;
  let first: bigint | undefined, cursor: bigint | undefined;
  let shaftTicks = 0n;
  const passes = [...frame.passes].sort((a, b) => {
    const order = a.executionIndex - b.executionIndex;
    if (order) return order;
    if (a.status !== 'measured') return b.status === 'measured' ? 1 : 0;
    if (b.status !== 'measured') return -1;
    return Number(BigInt(a.beginningTick) - BigInt(b.beginningTick)) ||
      Number(BigInt(a.endTick) - BigInt(b.endTick));
  });
  for (const pass of passes) {
    const shaft = pass.passName.startsWith('light-shaft-');
    if (pass.status !== 'measured') {
      if (shaft) stats.passes.push({ name: pass.passName, ms: null });
      continue;
    }
    const start = BigInt(pass.beginningTick), end = BigInt(pass.endTick);
    if (first === undefined || start < first) first = start;
    // Metal can report a shared start tick for overlapping scene and shaft passes.
    // Charge only the time beyond the latest completion across the whole frame.
    const effectiveStart = cursor === undefined || start > cursor ? start : cursor;
    const exclusiveTicks = end > effectiveStart ? end - effectiveStart : 0n;
    if (cursor === undefined || end > cursor) cursor = end;
    if (shaft) {
      stats.passes.push({ name: pass.passName, ms: ms(exclusiveTicks) });
      shaftTicks += exclusiveTicks;
    }
  }
  if (first === undefined || cursor === undefined) {
    stats.status = 'no measured passes';
    return stats;
  }
  stats.frameGpuMs = ms(cursor - first);
  stats.lightShaftMs = ms(shaftTicks);
  stats.sharePercent = stats.frameGpuMs > 0 ? 100 * stats.lightShaftMs / stats.frameGpuMs : null;
  return stats;
}

export function installTelemetry(
  host: GameHost,
  getRenderer: () => Renderer | undefined,
  shouldSampleGpuTimings: () => boolean = () => true,
) {
  let completed = -1, frameCount = 0;
  let fps: number | null = null;
  const times: number[] = [];
  let epoch = '', graph: number | undefined;
  let gpu = missing('warming up');
  let pending = false, disposed = false, version = 0, sampled = -Infinity;
  let staged: GpuStats | undefined;
  let inspection: LightShaftInspection | null = null;
  let backend: string | null = null;
  let effective: RenderPathMode | undefined;
  let inspected = -Infinity;

  function invalidate() {
    version++;
    pending = false;
    staged = undefined;
    sampled = inspected = -Infinity;
    gpu = missing('warming up');
  }

  function resumeTimings() {
    sampled = -Infinity;
  }

  function onCompleted(event: Event) {
    if (!(event instanceof CustomEvent)) return;
    const f: BrowserFrameCompleted = event.detail;
    if (f.presentation !== 'ready' || f.frameId <= completed ||
      epoch !== f.worldIdentity + '/' + f.deviceGeneration) return;
    completed = f.frameId;
    frameCount++;
    const now = performance.now();
    times.push(now);
    while (times.length > 2 && times[1]! < now - 1000) times.shift();
    if (now > times[0]!) fps = (times.length - 1) * 1000 / (now - times[0]!);
    if (staged && (staged.frameId ?? Infinity) <= completed) {
      gpu = staged;
      staged = undefined;
    }
  }

  function acceptReadyFrame(f: BrowserFrameSubmitted): boolean {
    const { receipt, frameId, deviceGeneration, graphGeneration } = f;
    if (disposed || receipt?.presentation !== 'ready') return false;
    if (receipt.frameId !== frameId || receipt.deviceGeneration !== deviceGeneration) return false;
    if (receipt.graphGeneration !== graphGeneration) return false;
    const key = f.worldIdentity + '/' + deviceGeneration;
    if (epoch !== key) {
      completed = -1;
      times.length = 0;
      fps = null;
    }
    if (epoch !== key || graph !== graphGeneration) {
      epoch = key;
      graph = graphGeneration;
      invalidate();
    }
    return true;
  }

  function applyObservedTimings(
    result: Awaited<ReturnType<NonNullable<ReturnType<typeof getRenderer>>['observe']>>,
    f: BrowserFrameSubmitted,
  ) {
    if (!result.ok) {
      gpu = missing(result.error.code);
      return;
    }
    const { timings } = result.value;
    if (!timings || !('frame' in timings)) {
      const code = !timings ? 'unavailable' : timings.status === 'failed' ? timings.error.code : timings.reason.code;
      gpu = missing(code);
      return;
    }
    const frame = timings.frame;
    const matchesIds =
      result.value.frameId === f.frameId &&
      result.value.deviceGeneration === f.deviceGeneration &&
      frame.frameId === f.frameId &&
      frame.deviceGeneration === f.deviceGeneration &&
      frame.graphGeneration === f.graphGeneration;
    if (!matchesIds) return;
    const stats = summarizeGpu(frame);
    if (f.frameId <= completed) gpu = stats;
    else staged = stats;
  }

  async function submit(f: BrowserFrameSubmitted) {
    if (!acceptReadyFrame(f) || !shouldSampleGpuTimings()) return;
    const now = performance.now();
    if (pending || staged || now - sampled < GPU_TIMINGS_INTERVAL_MS) return;
    const renderer = getRenderer();
    if (renderer?.state() !== 'alive') return;
    sampled = now;
    pending = true;
    const token = version;
    try {
      const result = await renderer.observe(f.receipt!, { include: ['timings'] });
      if (token !== version || disposed || renderer.state() !== 'alive') return;
      applyObservedTimings(result, f);
    } catch {
      if (token === version) gpu = missing('observation failed');
    } finally {
      if (token === version) pending = false;
    }
  }

  const canvas = typeof HTMLCanvasElement !== 'undefined' && host.canvas instanceof HTMLCanvasElement
    ? host.canvas : undefined;
  const stop = canvas && subscribeBrowserFrameSubmitted(canvas, submit);
  canvas?.addEventListener(FORGEAX_FRAME_COMPLETED_EVENT, onCompleted);
  const unsubscribe = getRenderer()?.subscribe(event => {
    if (event.kind === 'state-changed' && event.current !== 'alive') invalidate();
  });
  return {
    invalidate,
    resumeTimings,
    read(path: RenderPathMode): LightShaftTelemetrySnapshot {
      const now = performance.now();
      if (now - inspected >= 240) {
        inspected = now;
        inspection = null;
        backend = null;
        effective = undefined;
        try {
          const renderer = getRenderer();
          if (renderer?.state() === 'alive') {
            const view = renderer.inspect();
            inspection = view.lightShafts;
            backend = view.capabilities.backendKind;
            effective = view.viewConfiguration?.effective.renderPath ?? view.profile.renderPath;
            if (!canvas) frameCount = view.frame.frameId;
          }
        } catch {
          gpu = missing('inspection unavailable');
        }
      }
      return {
        frameCount,
        fps,
        backend,
        renderPath: effective ?? path,
        lightShafts: inspection,
        ...summarizeLightShaftInspection(inspection),
        gpu,
      };
    },
    dispose() {
      disposed = true;
      stop?.();
      unsubscribe?.();
      canvas?.removeEventListener(FORGEAX_FRAME_COMPLETED_EVENT, onCompleted);
    },
  };
}
