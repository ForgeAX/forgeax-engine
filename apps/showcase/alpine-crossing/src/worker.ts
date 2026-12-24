import { createStage, type Options } from './stage';

type StageInstance = Awaited<ReturnType<typeof createStage>>;

let stage: StageInstance | undefined;
let canvas: OffscreenCanvas | undefined;

export type RpcRequest =
  | {
      readonly id: number;
      readonly op: 'init';
      readonly canvas: OffscreenCanvas;
      readonly state: Options;
      readonly record: boolean;
    }
  | {
      id: number;
      op: 'render';
      state: Options;
      moving: boolean;
      image: boolean;
      width: number;
      height: number;
    }
  | { id: number; op: 'drain' | 'capture' }
  | { readonly id: number; readonly op: 'summary' }
  | {
      readonly id: number;
      readonly op: 'inventory';
      readonly opts?: Parameters<StageInstance['inventory']>[0];
    }
  | {
      readonly id: number;
      readonly op: 'benchWindow';
      readonly cfg: Parameters<StageInstance['benchWindow']>[0];
    }
  | { readonly id: number; readonly op: 's05Settle'; readonly maxRounds?: number | undefined }
  | { readonly id: number; readonly op: 's05Step' }
  | { readonly id: number; readonly op: 's05Telemetry' }
  | { readonly id: number; readonly op: 's05Ledger' }
  | {
      readonly id: number;
      readonly op: 's05BudgetTier';
      readonly tier: 'tier1' | 'tier2' | number;
    };

async function renderWorkerFrame(
  stage: StageInstance,
  canvas: OffscreenCanvas,
  msg: Extract<RpcRequest, { op: 'render' }>,
) {
  if (canvas.width !== msg.width || canvas.height !== msg.height) {
    await stage.drain();
    canvas.width = msg.width;
    canvas.height = msg.height;
  }
  const pixels = await stage.render(
    msg.state,
    msg.image,
    msg.moving ? (frameId, t) => self.postMessage({ kind: 'completed', frameId, t }) : undefined,
  );
  return msg.moving ? {} : { summary: stage.summary(), pixels };
}

async function handleRpc(msg: RpcRequest): Promise<unknown> {
  if (msg.op === 'init') {
    canvas = msg.canvas;
    stage = await createStage(
      msg.canvas,
      msg.state,
      (key, f) => self.postMessage({ kind: 'progress', key, f }),
      msg.record,
    );
    return { enabled: !!stage.s05FullScene };
  }
  if (!stage || !canvas) throw new Error('Alpine worker stage not initialized');
  switch (msg.op) {
    case 'drain':
      return stage.drain();
    case 'capture':
      return stage.capture();
    case 'render':
      return renderWorkerFrame(stage, canvas, msg);
    case 'summary':
      return stage.summary();
    case 'inventory':
      return await stage.inventory(msg.opts);
    case 'benchWindow':
      return await stage.benchWindow(msg.cfg);
    case 's05Settle':
      return (await stage.s05FullScene?.settleCurrentView(msg.maxRounds)) ?? null;
    case 's05Step':
      return (await stage.s05FullScene?.stepCurrentView()) ?? null;
    case 's05Telemetry':
      return stage.s05FullScene?.getTelemetry() ?? null;
    case 's05Ledger':
      return stage.s05FullScene?.getOverBudgetLedger() ?? null;
    case 's05BudgetTier':
      stage.s05FullScene?.setBudgetTier(msg.tier);
      return stage.s05FullScene?.getBudgetBytes() ?? null;
  }
}

// Keep diagnostics, controls and the timing loop ordered on a single stage.
let pending = Promise.resolve();
self.addEventListener('message', (event: MessageEvent<RpcRequest>) => {
  const msg = event.data;
  if (!msg || typeof msg.id !== 'number') return;
  pending = pending
    .then(() => handleRpc(msg))
    .then((value) => {
      self.postMessage({ kind: 'rpc-reply', id: msg.id, ok: true, value });
    })
    .catch((cause) => {
      const detail = cause instanceof Error ? cause.stack || cause.message : String(cause);
      self.postMessage({ kind: 'rpc-reply', id: msg.id, ok: false, error: detail });
    });
});
