// @forgeax/engine-app/internal/browser-remote-bridge — DEV-only page-side bridge
// that makes a live BROWSER engine drivable over a loopback relay.
//
// WHY: @forgeax/engine-remote's only external transport is a Node WebSocket
// server (packages/remote/src/server.ts). A browser page cannot bind a listening
// socket, so createApp's startServer attempt throws on ws's browser shim and
// app.remote stays undefined — the running engine is unreachable in a real
// `pnpm --filter <app> dev` browser. But a page CAN dial OUT. So we open a
// WebSocket CLIENT to the loopback relay
// (scripts/remote/remote-bridge-server.mjs) and run
// @forgeax/engine-remote/execute (the ws-free eval core) in the page realm
// against the live world/renderer/assets/rhiCapture. A CLI POSTs to the relay;
// the relay forwards to us; we eval and reply. This is the engine-side mirror of
// the editor's ViewportComponent DEV bridge.
//
// This module is reached only through the optional browser host adapter, so
// production hosts that do not provide the bridge capability never bundle it.
// It carries NO static top-level @forgeax/engine-remote
// dependency — the eval core is pulled by a further dynamic import, keeping
// @forgeax/engine-app free of a runtime dep on @forgeax/engine-remote (same
// discipline as the createApp startServer path). The import is deliberately
// left visible to Vite: the SDK host aliases the focused package to its exact
// installed path, while @vite-ignore would make a browser resolve the bare
// specifier from the consumer document root and yield a 500.

import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { defineSystem, Update, type World } from '@forgeax/engine-ecs';
import type { Profiler } from '@forgeax/engine-profiler';
import type { ExecuteContext } from '@forgeax/engine-remote/execute';
import type { ExecutionApp, ExecutionRemoteEval } from '../types';

type ExecuteResult = { ok: true; value: unknown } | { ok: false; error: unknown };

export type BrowserBridgeResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: Record<string, unknown> };

export interface BrowserRemoteBridgeDeps
  extends Omit<ExecuteContext, 'world' | 'assets' | 'importModule'> {
  readonly world: World;
  /** Remote root `assets` is the App's AssetRegistry, not the render service. */
  readonly assets: AssetRegistry;
  /** The host's already-loaded runtime namespace; preserves component-token identity. */
  readonly runtimeModule?: unknown;
  /** Relay port. */
  readonly port: string;
}

export interface BrowserExecutionBridgeDeps
  extends Pick<ExecutionApp, 'clearInput' | 'beginInputLease' | 'finishProfiler'> {
  readonly execute: NonNullable<ExecutionRemoteEval>;
  /** Read Host-owned execution facts without waiting for a Worker frame boundary. */
  readonly readStatus: () => unknown;
  readonly port: string;
}

/**
 * Page query parameter carrying the DevKit live owner's bridge token. The owner
 * appends it only to the page it launched; every other page served by the same
 * Vite (a human tab, an agent's own browser) dials without it.
 */
const BRIDGE_OWNER_PARAM = 'forgeaxBridge';
/**
 * Final close codes from the live owner: 4403 for a page without its current
 * token, 4409 for an owner page replaced by a newer one. Neither is retried.
 */
const BRIDGE_FINAL_CLOSES = new Set([4403, 4409]);

/** Read once at install so later query rewrites by the game keep the token. */
function bridgeUrl(port: string): string {
  const token =
    typeof location === 'undefined'
      ? null
      : new URLSearchParams(location.search).get(BRIDGE_OWNER_PARAM);
  const query = token === null ? '' : `?${BRIDGE_OWNER_PARAM}=${encodeURIComponent(token)}`;
  return `ws://127.0.0.1:${port}/bridge${query}`;
}

/** An observer page keeps running its game; it stops dialing instead of contending. */
function refusedByOwner(event: CloseEvent): boolean {
  if (!BRIDGE_FINAL_CLOSES.has(event.code)) return false;
  console.warn(
    `[forgeax] ${event.reason || `live bridge closed ${event.code}`}: this page runs normally without the live bridge; ` +
      'only the newest page launched by `forgeax dev` owns it. Drive that session with `forgeax dev status|eval`.',
  );
  return true;
}

function revokeInputLease(input: unknown): void {
  if (input !== null && typeof input === 'object') {
    const value = input as {
      revokeInjectedLease?: () => void;
      clearInjected?: () => void;
    };
    value.revokeInjectedLease?.();
    if (value.revokeInjectedLease === undefined) value.clearInjected?.();
  }
}

function beginInputLease(input: unknown): void {
  if (input !== null && typeof input === 'object')
    (input as { beginInjectedLease?: () => void }).beginInjectedLease?.();
}

function createInputLease(input: unknown): {
  readonly value: unknown;
  readonly revoke: () => void;
} {
  if (input !== null && typeof input === 'object') {
    const create = (input as { createInjectedLease?: () => unknown }).createInjectedLease;
    if (typeof create === 'function') {
      const value = create.call(input);
      return { value, revoke: () => revokeInputLease(value) };
    }
  }
  return { value: input, revoke: () => revokeInputLease(input) };
}

interface BridgeMessage {
  readonly type?: string;
  readonly id?: number;
  readonly code?: string;
  readonly worldIdentity?: string;
  readonly captureId?: string;
}

function finishRequestedCapture(value: unknown, world: World, message: BridgeMessage): void {
  if (value === null || typeof value !== 'object') return;
  const profiler = value as Partial<Pick<Profiler, 'activeCaptureId' | 'activeSession'>>;
  try {
    const active = profiler.activeSession?.();
    const id = profiler.activeCaptureId?.();
    if (
      active !== undefined &&
      (message.worldIdentity === undefined || message.worldIdentity === world.identity) &&
      (message.captureId === undefined || message.captureId === id)
    )
      active.finish?.();
  } catch {
    // Diagnostic cleanup must not interrupt the World.
  }
}

type BridgeReply =
  | { readonly type: 'started'; readonly id: number }
  | { readonly type: 'canceled'; readonly id: number; readonly admitted: boolean }
  | { readonly type: 'result'; readonly id: number; readonly payload: BrowserBridgeResult };

/** The relay owns request timeouts. Replies follow the current socket across reconnects. */
function connectBridge(
  port: string,
  receive: (message: BridgeMessage) => void,
  clearInput: () => void,
  stop: () => void,
) {
  const url = bridgeUrl(port);
  let socket: WebSocket | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let backoff = 1000;
  let stopped = false;
  const connect = () => {
    if (stopped) return;
    let current: WebSocket;
    try {
      current = new WebSocket(url);
    } catch {
      return;
    }
    socket = current;
    current.addEventListener('open', () => {
      backoff = 1000;
    });
    current.addEventListener('message', (event: MessageEvent) => {
      if (current !== socket) return;
      let message: BridgeMessage;
      try {
        message = JSON.parse(typeof event.data === 'string' ? event.data : '');
      } catch {
        return;
      }
      if (message?.type === 'input-clear') clearInput();
      else if (message) receive(message);
    });
    current.addEventListener('close', (event) => {
      if (current !== socket) return;
      socket = undefined;
      clearInput();
      if (stopped || refusedByOwner(event)) return;
      retry = setTimeout(connect, backoff);
      backoff = Math.min(backoff * 2, 15_000);
    });
    current.addEventListener('error', () => {
      try {
        current.close();
      } catch {
        /* Already closed. */
      }
    });
  };
  connect();
  return {
    send(message: BridgeReply) {
      try {
        socket?.send(JSON.stringify(message));
      } catch {
        /* The relay times out lost replies. */
      }
    },
    dispose() {
      if (stopped) return;
      stopped = true;
      clearTimeout(retry);
      clearInput();
      stop();
      const current = socket;
      socket = undefined;
      try {
        current?.close();
      } catch {
        /* Already closed. */
      }
    },
  };
}

/** The Worker owns eval admission and completion; the browser owns its socket. */
export async function installBrowserExecutionBridge(
  deps: BrowserExecutionBridgeDeps,
): Promise<() => void> {
  const pending = new Map<number, ReturnType<NonNullable<ExecutionRemoteEval>>>();
  const reply = (id: number, result: ExecuteResult) => {
    try {
      relay.send({ type: 'result', id, payload: serializeBridgeResult(result) });
    } catch {
      /* A non-serializable reply follows the relay timeout. */
    }
  };
  const relay = connectBridge(
    deps.port,
    (message) => {
      if (message.type === 'input-lease-open') return deps.beginInputLease?.();
      if (message.type === 'profile-finish') {
        deps.finishProfiler?.({
          ...(message.worldIdentity === undefined ? {} : { worldIdentity: message.worldIdentity }),
          ...(message.captureId === undefined ? {} : { captureId: message.captureId }),
        });
        return;
      }
      if (!Number.isSafeInteger(message.id)) return;
      const id = message.id as number;
      if (message.type === 'status') {
        try {
          reply(id, { ok: true, value: deps.readStatus() });
        } catch (error) {
          reply(id, { ok: false, error });
        }
      } else if (message.type === 'cancel') {
        void pending
          .get(id)
          ?.cancel()
          .then((admitted) => relay.send({ type: 'canceled', id, admitted }));
      } else if (message.type === 'eval' && typeof message.code === 'string') {
        const call = deps.execute(message.code, message.worldIdentity);
        pending.set(id, call);
        void call.started.then(
          () => relay.send({ type: 'started', id }),
          () => {},
        );
        void call.then(
          (value) => {
            pending.delete(id);
            reply(id, { ok: true, value });
          },
          (error) => {
            pending.delete(id);
            reply(id, { ok: false, error });
          },
        );
      }
    },
    () => deps.clearInput?.(),
    () => {
      for (const call of pending.values()) call.cancel();
      pending.clear();
    },
  );
  return relay.dispose;
}

/** Serialize a RemoteError-shaped object (or any thrown value) into a JSON-safe
 *  {code, expected, hint, detail?} envelope. AI users branch on error.code by
 *  property access, so the four structured fields must survive the wire. */
function serializeError(error: unknown): Record<string, unknown> {
  if (error !== null && typeof error === 'object') {
    const e = error as {
      code?: unknown;
      expected?: unknown;
      hint?: unknown;
      detail?: unknown;
      message?: unknown;
    };
    const out: Record<string, unknown> = {
      code: typeof e.code === 'string' ? e.code : 'script-runtime-error',
    };
    if (typeof e.expected === 'string') out.expected = e.expected;
    if (typeof e.hint === 'string') out.hint = e.hint;
    if (e.detail !== undefined) out.detail = e.detail;
    if (out.hint === undefined && typeof e.message === 'string') out.hint = e.message;
    return out;
  }
  return { code: 'script-runtime-error', hint: String(error) };
}

function isArrayIndex(key: string): boolean {
  const index = Number(key);
  return Number.isInteger(index) && index >= 0 && index < 4_294_967_295 && String(index) === key;
}

/** Reject values JSON.stringify would silently omit, coerce, or flatten. */
function assertJsonSafe(value: unknown, ancestors = new WeakSet<object>()): void {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('non-finite number');
    return;
  }
  if (
    typeof value === 'undefined' ||
    typeof value === 'function' ||
    typeof value === 'symbol' ||
    typeof value === 'bigint'
  )
    throw new TypeError('value is not JSON-safe');
  if (typeof value !== 'object') throw new TypeError('value is not JSON-safe');
  if (ancestors.has(value)) throw new TypeError('cyclic value');
  const prototype = Object.getPrototypeOf(value);
  if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null)
    throw new TypeError('custom object prototype');
  if (typeof (value as { readonly toJSON?: unknown }).toJSON === 'function')
    throw new TypeError('custom toJSON');
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index++) {
        if (!Object.hasOwn(value, index)) throw new TypeError('sparse array');
        assertJsonSafe(value[index], ancestors);
      }
      for (const key of Object.keys(value)) {
        if (!isArrayIndex(key)) throw new TypeError('array property is omitted by JSON');
      }
    } else {
      for (const key of Object.keys(value))
        assertJsonSafe((value as Record<string, unknown>)[key], ancestors);
    }
    for (const symbol of Object.getOwnPropertySymbols(value)) {
      if (Object.prototype.propertyIsEnumerable.call(value, symbol))
        throw new TypeError('symbol property is omitted by JSON');
    }
  } finally {
    ancestors.delete(value);
  }
}

/** Keep transport failures explicit. A result that cannot cross the JSON
 * relay is an eval failure, never a successful marker string. */
export function serializeBridgeResult(result: ExecuteResult): BrowserBridgeResult {
  const envelope: BrowserBridgeResult = result.ok
    ? { ok: true, value: result.value }
    : { ok: false, error: serializeError(result.error) };
  try {
    assertJsonSafe(envelope);
    const serialized = JSON.stringify(envelope);
    if (serialized === undefined) throw new TypeError('undefined JSON envelope');
    return envelope;
  } catch (cause) {
    return {
      ok: false,
      error: {
        code: 'script-result-unserializable',
        expected: 'a JSON-serializable eval result',
        hint: 'return plain JSON data; omit cyclic values, BigInt, functions, and engine handles',
        detail: { cause: cause instanceof Error ? cause.message : String(cause) },
      },
    };
  }
}

/**
 * Install the optional browser remote bridge. The host adapter decides whether
 * this capability is available in the current tool environment.
 *
 * Returns a teardown function that stops reconnection and closes the socket.
 * The host adapter owns any hot-reload disposal registration.
 */
export async function installBrowserRemoteBridge(
  deps: BrowserRemoteBridgeDeps,
): Promise<() => void> {
  const { world, renderer, assets, rhiCapture, profiler, execution, plugins, simulation, port } =
    deps;

  const currentInput = () =>
    simulation && typeof simulation === 'object'
      ? (simulation as { readonly input?: unknown }).input
      : undefined;

  // The ws-free eval core. Dynamic import keeps @forgeax/engine-app free of a
  // static @forgeax/engine-remote dependency while allowing the consumer's
  // Vite config to resolve the focused package through its SDK alias.
  const mod = await import('@forgeax/engine-remote/execute');
  const executeScript = mod.executeScript;
  const importModule = (specifier: string): Promise<unknown> => {
    // The host app and the bridge must share the same component-token objects.
    // Vite can otherwise serve `/@id/@forgeax/engine-runtime` as a second
    // module graph entry, so `world.get(entity, Transform)` sees a different
    // Component id even though the token has the same name and schema.
    if (specifier === '@forgeax/engine-runtime') {
      return deps.runtimeModule !== undefined
        ? Promise.resolve(deps.runtimeModule)
        : import('@forgeax/engine-runtime');
    }
    const browserSpecifier = specifier.startsWith('@') ? `/@id/${specifier}` : specifier;
    return import(/* @vite-ignore */ browserSpecifier);
  };

  // Frame-start eval queue: a WebSocket `message` fires at an arbitrary phase of
  // the rAF tick, so running eval inline would land world writes at an
  // unpredictable phase. Enqueue instead and drain from Update system (frame
  // start) so every bridge write passes through this frame's systems.
  const evalQueue: Array<{ id: number; code: string; worldIdentity: string }> = [];
  const cancelledEvalIds = new Set<number>();
  const runningEvalIds = new Set<number>();

  const drainEvalQueue = (): void => {
    if (evalQueue.length === 0) return;
    // Snapshot + clear so an eval that enqueues runs next frame, not in an
    // unbounded same-frame loop.
    const jobs = evalQueue.splice(0, evalQueue.length);
    for (const job of jobs) {
      if (cancelledEvalIds.delete(job.id)) continue;
      if (job.worldIdentity !== world.identity) {
        stale(job.id, 'The request crossed a World replacement before admission.');
        continue;
      }
      relay.send({ type: 'started', id: job.id });
      void (async () => {
        // Once drained, cancellation can no longer remove the job. The relay
        // must receive an admitted=true witness and keep tracking the result.
        runningEvalIds.add(job.id);
        const inputLease = createInputLease(currentInput());
        const simulationForEval =
          simulation !== undefined && simulation !== null && typeof simulation === 'object'
            ? { ...(simulation as Record<string, unknown>), input: inputLease.value }
            : simulation;
        let res: ExecuteResult;
        try {
          res = await executeScript(job.code, {
            world,
            renderer,
            assets,
            rhiCapture,
            profiler: profiler,
            execution,
            plugins,
            simulation: simulationForEval,
            importModule,
          });
        } catch (e) {
          reply(job.id, {
            ok: false,
            error: { code: 'BRIDGE_EVAL_THREW', hint: String((e as Error)?.message ?? e) },
          });
          return;
        } finally {
          // A late completion from an older eval can only revoke its own
          // generation. The CompositeInputBackend ignores this call once a
          // newer execution owns the lease.
          inputLease.revoke();
          runningEvalIds.delete(job.id);
        }
        reply(job.id, serializeBridgeResult(res));
      })();
    }
  };
  const systemToken1 = defineSystem({
    name: 'browser-remote-bridge-drain-eval-queue',
    queries: [],
    fn: drainEvalQueue,
  });
  world.addSystem(Update, systemToken1).unwrap();

  const reply = (id: number, payload: BrowserBridgeResult) =>
    relay.send({ type: 'result', id, payload });
  const stale = (id: number, hint: string) =>
    reply(id, {
      ok: false,
      error: { code: 'live-world-stale', hint, detail: { worldIdentity: world.identity } },
    });
  const relay = connectBridge(
    port,
    (msg) => {
      if (msg.type === 'input-lease-open') return beginInputLease(currentInput());
      if (msg.type === 'profile-finish') return finishRequestedCapture(profiler, world, msg);
      if (typeof msg.id !== 'number') return;
      if (msg.type === 'status') {
        const executionReport =
          execution !== null && typeof execution === 'object'
            ? (execution as { readonly report?: () => unknown }).report?.()
            : undefined;
        const workers =
          executionReport !== null && typeof executionReport === 'object'
            ? (executionReport as { readonly workers?: unknown }).workers
            : undefined;
        reply(
          msg.id,
          serializeBridgeResult({
            ok: true,
            value: { worldIdentity: world.identity, execution: executionReport, workers },
          }),
        );
        return;
      }
      if (msg.type === 'cancel') {
        const index = evalQueue.findIndex((job) => job.id === msg.id);
        const admitted = runningEvalIds.has(msg.id);
        if (index >= 0) evalQueue.splice(index, 1);
        else if (!admitted) cancelledEvalIds.add(msg.id);
        relay.send({ type: 'canceled', id: msg.id, admitted: index < 0 && admitted });
        return;
      }
      if (msg.type !== 'eval' || typeof msg.code !== 'string') return;
      if (msg.worldIdentity !== undefined && msg.worldIdentity !== world.identity) {
        stale(msg.id, 'The request belongs to an older World; fetch dev status and retry.');
        return;
      }
      evalQueue.push({
        id: msg.id,
        code: msg.code,
        worldIdentity: msg.worldIdentity ?? world.identity,
      });
    },
    () => revokeInputLease(currentInput()),
    () => {
      evalQueue.length = 0;
      cancelledEvalIds.clear();
      world.removeSystem(Update, systemToken1);
    },
  );
  return relay.dispose;
}
