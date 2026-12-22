import type { createStage, Options } from './stage';
import type { RpcRequest } from './worker';

type Stage = Awaited<ReturnType<typeof createStage>>;
type Summary = ReturnType<Stage['summary']>;
type Payload<T> = T extends { id: number } ? Omit<T, 'id'> : never;

export async function createWorkerStage(
  canvas: HTMLCanvasElement,
  state: Options,
  progress: (key: string, fraction: number) => void,
  fail: (error: unknown) => void,
  dimensions: () => { width: number; height: number },
) {
  const offscreen = canvas.transferControlToOffscreen();
  const worker = new Worker(new URL(`./worker.js${location.search}`, location.href), {
    type: 'module',
  });
  let completed: ((id: number, t: number) => void) | undefined;
  let aborted: Error | undefined;
  function abort(reason: string) {
    if (aborted) return;
    aborted = new Error(reason);
    for (const entry of inflight.values()) entry.reject(aborted);
    inflight.clear();
    worker.terminate();
    fail(aborted);
  }
  let rpcSeq = 0;
  const inflight = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: unknown) => void }
  >();
  worker.addEventListener('message', (event: MessageEvent) => {
    const data = event.data as
      | { kind: 'completed'; frameId: number; t: number }
      | { kind: 'progress'; key: string; f: number }
      | { kind: 'rpc-reply'; id: number; ok: boolean; value?: unknown; error?: string };
    if (!data) return;
    if (data.kind === 'completed') {
      completed?.(data.frameId, data.t);
      return;
    }
    if (data.kind === 'progress') {
      progress(data.key, data.f);
      return;
    }
    if (data.kind === 'rpc-reply') {
      const entry = inflight.get(data.id);
      if (!entry) return;
      inflight.delete(data.id);
      if (data.ok) entry.resolve(data.value);
      else entry.reject(new Error(data.error ?? 'Worker RPC failed'));
    }
  });
  worker.addEventListener('error', (event) => {
    abort(event.message || 'Alpine worker error');
  });
  worker.addEventListener('messageerror', () => abort('Unreadable worker response'));
  const call = <T>(payload: Payload<RpcRequest>, transfer?: Transferable[]): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      if (aborted) return reject(aborted);
      const id = ++rpcSeq;
      inflight.set(id, { resolve: resolve as (v: unknown) => void, reject });
      try {
        worker.postMessage({ ...payload, id }, transfer ?? []);
      } catch (cause) {
        inflight.delete(id);
        reject(cause);
      }
    });
  const init = await call<{ enabled: boolean }>(
    {
      op: 'init',
      canvas: offscreen,
      state,
      record: new URLSearchParams(location.search).has('record'),
    },
    [offscreen],
  );
  let lastSummary: Summary;
  const benchWindowWithMainRaf = async (cfg: Parameters<Stage['benchWindow']>[0]) => {
    let active = true;
    let prevTs = 0;
    const mainRafIntervals: number[] = [];
    const tick = (ts: number) => {
      if (!active) return;
      if (prevTs > 0) mainRafIntervals.push(Number((ts - prevTs).toFixed(4)));
      prevTs = ts;
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    try {
      const res = await call<Record<string, unknown>>({ op: 'benchWindow', cfg });
      return { ...res, mainThreadRafIntervalsMs: mainRafIntervals };
    } finally {
      active = false;
    }
  };
  return {
    async render(options: Options, image = false, onComplete?: (id: number, t: number) => void) {
      completed = onComplete;
      const out = await call<{ summary?: Summary; pixels?: ImageData }>({
        op: 'render',
        state: options,
        image,
        moving: !!onComplete,
        ...dimensions(),
      });
      if (out.summary) lastSummary = out.summary;
      return out.pixels;
    },
    summary: () => lastSummary,
    summaryAsync: async () => {
      lastSummary = await call<Summary>({ op: 'summary' });
      return lastSummary;
    },
    capture: () => call<Uint8Array>({ op: 'capture' }),
    drain: () => call<void>({ op: 'drain' }),
    inventory: (opts?: Parameters<Stage['inventory']>[0]) => call({ op: 'inventory', opts }),
    benchWindow: benchWindowWithMainRaf,
    s02Streaming: undefined,
    s04Multimaterial: undefined,
    s05FullScene: init.enabled
      ? {
          settleCurrentView: (maxRounds?: number) => call({ op: 's05Settle', maxRounds }),
          stepCurrentView: () => call({ op: 's05Step' }),
          getTelemetry: () => call({ op: 's05Telemetry' }),
          getOverBudgetLedger: () => call({ op: 's05Ledger' }),
          setBudgetTier: (tier: 'tier1' | 'tier2' | number) => call({ op: 's05BudgetTier', tier }),
        }
      : undefined,
  };
}
