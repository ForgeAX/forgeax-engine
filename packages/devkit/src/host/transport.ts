import {
  HostAssemblyError,
  type HostAssemblyErrorCode,
  type HostErrorSummary,
} from './protocol.js';

export const HOST_ASSEMBLY_SERVICE = 'host/assembly.get' as const;
export const HOST_ACTIVATION_REPORT_SERVICE = 'host/assembly.report' as const;
export const HOST_ASSEMBLY_CHANGED_TOPIC = 'host/assembly.changed' as const;

/** Trusted identity created by the Host for one accepted connection. */
export interface HostCallerIdentity {
  readonly connectionId: string;
  readonly capability: string;
  readonly kind: 'in-process' | 'websocket' | 'cli' | 'frontend' | 'unknown';
  readonly sourceId?: string;
  readonly sourceGeneration?: number;
}

export interface HostTransportConnectOptions {
  readonly kind?: HostCallerIdentity['kind'];
  readonly sourceId?: string;
  readonly sourceGeneration?: number;
}

export interface HostPublishOptions {
  readonly excludeConnectionIds?: readonly string[];
  readonly connectionId?: string;
}

export interface HostRequestOptions {
  readonly signal?: AbortSignal;
  readonly generation?: number;
}

export interface HostServiceRequest<T = unknown> {
  readonly service: string;
  readonly payload: T;
  readonly generation: number;
  readonly signal: AbortSignal;
  readonly caller: HostCallerIdentity;
}

export type HostServiceHandler<TPayload = unknown, TResult = unknown> = (
  request: HostServiceRequest<TPayload>,
) => Promise<TResult> | TResult;

export interface HostTransportClient {
  readonly connected: boolean;
  readonly generation: number;
  readonly caller: HostCallerIdentity;
  request<TPayload, TResult>(
    service: string,
    payload: TPayload,
    options?: HostRequestOptions,
  ): Promise<TResult>;
  subscribe<T>(topic: string, listener: (payload: T) => void): () => void;
  onDisconnect(listener: (error: HostAssemblyError) => void): () => void;
  close(reason?: unknown): void | Promise<void>;
}

export interface HostTransportServer {
  readonly connectedClients: number;
  isConnected(caller: HostCallerIdentity): boolean;
  register<TPayload, TResult>(
    service: string,
    handler: HostServiceHandler<TPayload, TResult>,
  ): () => void;
  invalidate(service: string): void;
  snapshot(service: string): { readonly service: string; readonly generation: number } | undefined;
  publish<T>(topic: string, payload: T, options?: HostPublishOptions): void;
  connect(options?: HostTransportConnectOptions): HostTransportClient;
  onClientConnect(listener: (caller: HostCallerIdentity) => void): () => void;
  onClientDisconnect(listener: (caller: HostCallerIdentity) => void): () => void;
  close(reason?: unknown): void;
}

interface ServiceRecord {
  generation: number;
  handler: (request: HostServiceRequest<unknown>) => Promise<unknown> | unknown;
  pending: Set<AbortController>;
}

interface ClientState {
  readonly caller: HostCallerIdentity;
  readonly subscriptions: Map<string, Set<(payload: unknown) => void>>;
  readonly pending: Set<AbortController>;
  readonly disconnectListeners: Set<(error: HostAssemblyError) => void>;
}

const serviceUnavailable = (service: string, expected: string, hint: string) =>
  new HostAssemblyError('host-assembly-service-unavailable', expected, hint, { service });
const requestAborted = (
  service: string,
  expected = `request ${service} to start with a live AbortSignal`,
  hint = 'Start a fresh request with a live AbortSignal.',
) => new HostAssemblyError('host-assembly-request-aborted', expected, hint, { service });

const staleRequest = (service: string, generation: number, expected: string): HostAssemblyError =>
  new HostAssemblyError(
    'host-assembly-stale-request',
    expected,
    'Refresh the client capability after the backend service is enabled again.',
    { service, generation },
  );

const transportFailure = (service: string, reason: string): HostAssemblyError =>
  new HostAssemblyError(
    'host-transport-failure',
    `service ${service} to remain connected`,
    'Reconnect the frontend host and inspect the backend transport diagnostics.',
    { service, reason },
  );

function addSubscription<T>(
  map: Map<string, Set<(payload: unknown) => void>>,
  topic: string,
  listener: (payload: T) => void,
  onEmpty?: () => void,
): () => void {
  const set = map.get(topic) ?? new Set<(payload: unknown) => void>();
  map.set(topic, set);
  const fn = listener as (payload: unknown) => void;
  set.add(fn);
  return () => {
    if (set.delete(fn) && set.size === 0) {
      map.delete(topic);
      onEmpty?.();
    }
  };
}

export function createHostTransport(): HostTransportServer {
  const services = new Map<string, ServiceRecord>();
  const generations = new Map<string, number>();
  const clients = new Set<ClientState>();
  const connectListeners = new Set<(caller: HostCallerIdentity) => void>();
  const disconnectListeners = new Set<(caller: HostCallerIdentity) => void>();
  let closed = false;

  const retireService = (service: string, record: ServiceRecord): void => {
    for (const controller of record.pending) controller.abort();
    generations.set(service, record.generation + 1);
    services.delete(service);
  };

  const closeClient = (state: ClientState, reason?: unknown): void => {
    if (!clients.delete(state)) return;
    for (const controller of state.pending) controller.abort();
    state.pending.clear();
    state.subscriptions.clear();
    const callerSnapshot = Object.freeze({ ...state.caller });
    for (const listener of disconnectListeners) listener(callerSnapshot);
    const error = transportFailure('host/socket', String(reason ?? 'host connection closed'));
    for (const listener of state.disconnectListeners) listener(error);
    state.disconnectListeners.clear();
  };

  return {
    get connectedClients() {
      return clients.size;
    },
    isConnected(caller) {
      for (const client of clients) {
        if (
          client.caller.connectionId === caller.connectionId &&
          client.caller.capability === caller.capability
        )
          return true;
      }
      return false;
    },
    register(service, handler) {
      if (closed) throw new Error('host transport is closed');
      const previous = services.get(service);
      const generation = (generations.get(service) ?? 0) + 1;
      generations.set(service, generation);
      for (const controller of previous?.pending ?? []) controller.abort();
      const record: ServiceRecord = {
        generation,
        handler: handler as ServiceRecord['handler'],
        pending: new Set(),
      };
      services.set(service, record);
      return () => {
        if (services.get(service) === record) retireService(service, record);
      };
    },
    invalidate(service) {
      const current = services.get(service);
      if (current !== undefined) retireService(service, current);
    },
    snapshot(service) {
      const current = services.get(service);
      return current === undefined ? undefined : { service, generation: current.generation };
    },
    publish(topic, payload, options = {}) {
      for (const state of clients) {
        if (options.excludeConnectionIds?.includes(state.caller.connectionId)) continue;
        if (
          options.connectionId !== undefined &&
          state.caller.connectionId !== options.connectionId
        )
          continue;
        for (const listener of state.subscriptions.get(topic) ?? []) listener(payload);
      }
    },
    connect(options = {}) {
      if (closed) throw new Error('host transport is closed');
      const state: ClientState = {
        caller: Object.freeze({
          connectionId: `host-connection-${crypto.randomUUID()}`,
          capability: `host-capability-${crypto.randomUUID()}`,
          kind: options.kind ?? 'in-process',
          ...(options.sourceId === undefined ? {} : { sourceId: options.sourceId }),
          ...(options.sourceGeneration === undefined
            ? {}
            : { sourceGeneration: options.sourceGeneration }),
        }),
        subscriptions: new Map(),
        pending: new Set(),
        disconnectListeners: new Set(),
      };
      clients.add(state);
      try {
        for (const listener of connectListeners) listener(state.caller);
      } catch (error) {
        closeClient(state, error);
        throw error;
      }
      return {
        get connected() {
          return clients.has(state);
        },
        get generation() {
          let max = 0;
          for (const svc of services.values()) max = Math.max(max, svc.generation);
          return max;
        },
        get caller() {
          return state.caller;
        },
        async request(service, payload, options = {}) {
          if (!clients.has(state)) {
            throw serviceUnavailable(
              service,
              `service ${service} to be available on the current connection`,
              'Reconnect the frontend host before issuing another request.',
            );
          }
          if (options.signal?.aborted) throw requestAborted(service);
          const record = services.get(service);
          if (record === undefined) {
            const invalidated = generations.get(service);
            if (
              options.generation !== undefined &&
              invalidated !== undefined &&
              options.generation < invalidated
            ) {
              throw staleRequest(
                service,
                options.generation,
                `request generation ${options.generation} to match the invalidated service ${service}`,
              );
            }
            throw serviceUnavailable(
              service,
              `service ${service} to be registered`,
              'Wait for the backend plugin to activate before using this capability.',
            );
          }
          const generation = options.generation ?? record.generation;
          if (generation !== record.generation) {
            throw staleRequest(
              service,
              generation,
              `request generation ${generation} to match service ${service}`,
            );
          }
          const controller = new AbortController();
          const abortFromCaller = () => controller.abort();
          options.signal?.addEventListener('abort', abortFromCaller, { once: true });
          record.pending.add(controller);
          state.pending.add(controller);
          let onAbort: (() => void) | undefined;
          try {
            if (controller.signal.aborted) {
              throw requestAborted(
                service,
                `request ${service} not to be aborted before execution`,
                'Start a fresh request with a live AbortSignal.',
              );
            }
            const aborted = new Promise<never>((_, reject) => {
              onAbort = () =>
                reject(
                  requestAborted(
                    service,
                    `request ${service} to finish before its service is closed or invalidated`,
                    'Treat the capability as withdrawn and refresh the service before retrying.',
                  ),
                );
              controller.signal.addEventListener('abort', onAbort, { once: true });
            });
            const result = await Promise.race([
              Promise.resolve(
                record.handler({
                  service,
                  payload,
                  generation,
                  signal: controller.signal,
                  caller: Object.freeze({ ...state.caller }),
                }),
              ),
              aborted,
            ]);
            if (controller.signal.aborted) {
              throw requestAborted(
                service,
                `request ${service} to finish before its service is invalidated`,
                'Treat the capability as withdrawn and refresh the service before retrying.',
              );
            }
            return result as never;
          } finally {
            if (onAbort) controller.signal.removeEventListener('abort', onAbort);
            record.pending.delete(controller);
            state.pending.delete(controller);
            options.signal?.removeEventListener('abort', abortFromCaller);
          }
        },
        subscribe(topic, listener) {
          return clients.has(state)
            ? addSubscription(state.subscriptions, topic, listener)
            : () => {};
        },
        onDisconnect(listener) {
          if (!clients.has(state)) {
            listener(transportFailure('host/socket', 'host connection is already closed'));
            return () => {};
          }
          state.disconnectListeners.add(listener);
          return () => state.disconnectListeners.delete(listener);
        },
        close(reason) {
          closeClient(state, reason);
        },
      };
    },
    onClientConnect(listener) {
      connectListeners.add(listener);
      return () => connectListeners.delete(listener);
    },
    onClientDisconnect(listener) {
      disconnectListeners.add(listener);
      return () => disconnectListeners.delete(listener);
    },
    close(reason) {
      if (closed) return;
      closed = true;
      for (const svc of services.values()) for (const c of svc.pending) c.abort();
      services.clear();
      for (const client of [...clients]) closeClient(client, reason);
      generations.clear();
      connectListeners.clear();
      disconnectListeners.clear();
    },
  };
}

/** Minimal socket shape shared by browser WebSocket and Node `ws` instances. */
export interface HostSocketLike {
  readonly readyState?: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener?(type: string, listener: (...args: unknown[]) => void): void;
  removeEventListener?(type: string, listener: (...args: unknown[]) => void): void;
  on?(type: string, listener: (...args: unknown[]) => void): void;
  off?(type: string, listener: (...args: unknown[]) => void): void;
}

type HostWireMessage =
  | {
      readonly kind: 'request';
      readonly id: string;
      readonly service: string;
      readonly payload: unknown;
      readonly generation?: number;
    }
  | { readonly kind: 'cancel'; readonly id: string }
  | { readonly kind: 'subscribe'; readonly topic: string }
  | { readonly kind: 'unsubscribe'; readonly topic: string }
  | {
      readonly kind: 'response';
      readonly id: string;
      readonly ok: boolean;
      readonly value?: unknown;
      readonly error?: HostErrorSummary;
      readonly generation?: number;
    }
  | { readonly kind: 'event'; readonly topic: string; readonly payload: unknown };

function addSocketListener(
  socket: HostSocketLike,
  type: string,
  listener: (...args: unknown[]) => void,
): () => void {
  if (socket.addEventListener !== undefined) {
    socket.addEventListener(type, listener);
    return () => socket.removeEventListener?.(type, listener);
  }
  socket.on?.(type, listener);
  return () => socket.off?.(type, listener);
}

function socketPayload(value: unknown): string | undefined {
  const data = Array.isArray(value) ? value[0] : value;
  if (typeof data === 'string') return data;
  if (data instanceof ArrayBuffer || data instanceof Uint8Array)
    return new TextDecoder().decode(data);
  if (data !== null && typeof data === 'object' && 'data' in data)
    return socketPayload((data as { readonly data?: unknown }).data);
  return undefined;
}

function parseWire(value: unknown): HostWireMessage | undefined {
  const source = socketPayload(value);
  if (source === undefined) return undefined;
  try {
    const parsed = JSON.parse(source) as { kind?: unknown } | null;
    return parsed !== null && typeof parsed === 'object' && typeof parsed.kind === 'string'
      ? (parsed as HostWireMessage)
      : undefined;
  } catch {
    return undefined;
  }
}

function serializeError(service: string, error: unknown): HostErrorSummary {
  const c = error as Partial<HostErrorSummary> | null;
  if (
    c &&
    typeof c === 'object' &&
    typeof c.code === 'string' &&
    typeof c.expected === 'string' &&
    typeof c.hint === 'string'
  )
    return {
      code: c.code,
      expected: c.expected,
      hint: c.hint,
      detail:
        c.detail && typeof c.detail === 'object'
          ? c.detail
          : { reason: String(c.detail ?? 'unknown failure') },
    };
  return {
    code: 'host-transport-failure',
    expected: `service ${service} to complete without an exception`,
    hint: 'Inspect the backend host process and reconnect before retrying.',
    detail: { service, reason: error instanceof Error ? error.message : String(error) },
  };
}

const WIRE_ERROR_CODES = new Set<string>([
  'host-assembly-activation-timeout',
  'host-assembly-cleanup-timeout',
  'host-assembly-invalid',
  'host-assembly-revision-mismatch',
  'host-assembly-reload-required',
  'host-assembly-service-unavailable',
  'host-assembly-stale-request',
  'host-assembly-request-aborted',
  'host-transport-failure',
]);

function errorFromSummary(service: string, s: HostErrorSummary): HostAssemblyError {
  if (WIRE_ERROR_CODES.has(s.code))
    return new HostAssemblyError(
      s.code as HostAssemblyErrorCode,
      s.expected,
      s.hint,
      s.detail as never,
    );
  return new HostAssemblyError('host-transport-failure', s.expected, s.hint, {
    ...s.detail,
    service,
    reason: s.detail.reason ? String(s.detail.reason) : s.code,
    remoteCode: s.code,
  });
}

const sendWire = (socket: HostSocketLike, message: HostWireMessage): void =>
  socket.send(JSON.stringify(message));

const socketOpen = (socket: HostSocketLike): boolean =>
  socket.readyState === undefined || socket.readyState === 1;

/** Connect one browser WebSocket (or an already-open Node `ws`) to a host server. */
export async function createHostWebSocketClient(
  socket: HostSocketLike,
): Promise<HostTransportClient> {
  if (socket.readyState !== undefined && socket.readyState > 1)
    throw transportFailure('host/connect', `socket already retired (state ${socket.readyState})`);
  if (!socketOpen(socket)) {
    await new Promise<void>((resolve, reject) => {
      const settle = (failure?: HostAssemblyError): void => {
        for (const off of offs) off();
        if (failure === undefined) resolve();
        else reject(failure);
      };
      const offs = [
        addSocketListener(socket, 'open', () => settle()),
        addSocketListener(socket, 'error', (c) =>
          settle(transportFailure('host/connect', String(c ?? 'socket error'))),
        ),
        addSocketListener(socket, 'close', () =>
          settle(transportFailure('host/connect', 'socket closed before opening')),
        ),
      ];
    });
  }
  const pending = new Map<
    string,
    { resolve(v: unknown): void; reject(r: unknown): void; cleanup(): void }
  >();
  const subscriptions = new Map<string, Set<(payload: unknown) => void>>();
  const disconnectListeners = new Set<(error: HostAssemblyError) => void>();
  let connected = true;
  let generation = 0;
  let sequence = 0;
  const caller: HostCallerIdentity = Object.freeze({
    connectionId: `host-client-${crypto.randomUUID()}`,
    capability: `host-client-capability-${crypto.randomUUID()}`,
    kind: 'websocket',
  });
  const disconnectError = (reason: unknown): HostAssemblyError =>
    reason instanceof HostAssemblyError
      ? reason
      : transportFailure('host/socket', reason instanceof Error ? reason.message : String(reason));

  const disconnect = (reason: unknown): void => {
    if (!connected) return;
    connected = false;
    for (const off of offs) off();
    socket.close();
    const err = disconnectError(reason);
    for (const req of pending.values()) {
      req.cleanup();
      req.reject(err);
    }
    pending.clear();
    subscriptions.clear();
    for (const listener of disconnectListeners) listener(err);
    disconnectListeners.clear();
  };

  const offs = [
    addSocketListener(socket, 'message', (event) => {
      const msg = parseWire(event);
      if (msg === undefined) return;
      if (msg.kind === 'event') {
        for (const listener of subscriptions.get(msg.topic) ?? []) listener(msg.payload);
        return;
      }
      if (msg.kind !== 'response') return;
      if (msg.generation !== undefined) generation = Math.max(generation, msg.generation);
      const req = pending.get(msg.id);
      if (req === undefined) return;
      pending.delete(msg.id);
      req.cleanup();
      if (msg.ok) req.resolve(msg.value);
      else
        req.reject(
          errorFromSummary(
            'host/socket',
            msg.error ?? serializeError('host/socket', 'unknown response failure'),
          ),
        );
    }),
    addSocketListener(socket, 'close', (r) => disconnect(disconnectError(r))),
    addSocketListener(socket, 'error', (r) => disconnect(disconnectError(r))),
  ];

  return {
    get connected() {
      return connected;
    },
    get generation() {
      return generation;
    },
    caller,
    request<TPayload, TResult>(
      service: string,
      payload: TPayload,
      options: HostRequestOptions = {},
    ): Promise<TResult> {
      if (!connected || !socketOpen(socket))
        return Promise.reject(disconnectError('socket is closed'));
      if (options.signal?.aborted) return Promise.reject(requestAborted(service));
      const id = `${Date.now().toString(36)}-${(++sequence).toString(36)}`;
      return new Promise<TResult>((resolve, reject) => {
        const abort = (): void => {
          const req = pending.get(id);
          if (req === undefined) return;
          pending.delete(id);
          req.cleanup();
          try {
            if (socketOpen(socket)) sendWire(socket, { kind: 'cancel', id });
          } catch {
            /* close/error listener reports transport failure */
          }
          reject(
            requestAborted(
              service,
              `request ${service} to finish before cancellation`,
              'Start a fresh request with a live AbortSignal.',
            ),
          );
        };
        const cleanup = (): void => options.signal?.removeEventListener('abort', abort);
        pending.set(id, { resolve: resolve as (v: unknown) => void, reject, cleanup });
        options.signal?.addEventListener('abort', abort, { once: true });
        if (options.signal?.aborted) {
          abort();
          return;
        }
        try {
          sendWire(socket, {
            kind: 'request',
            id,
            service,
            payload,
            ...(options.generation === undefined ? {} : { generation: options.generation }),
          });
        } catch (cause) {
          cleanup();
          pending.delete(id);
          reject(disconnectError(cause));
        }
      });
    },
    subscribe(topic, listener) {
      if (!connected || !socketOpen(socket)) return () => {};
      const hadTopic = subscriptions.has(topic);
      const unsub = addSubscription(subscriptions, topic, listener, () => {
        if (connected && socketOpen(socket)) sendWire(socket, { kind: 'unsubscribe', topic });
      });
      if (!hadTopic) sendWire(socket, { kind: 'subscribe', topic });
      return unsub;
    },
    onDisconnect(listener) {
      if (!connected) {
        listener(disconnectError('socket is already closed'));
        return () => {};
      }
      disconnectListeners.add(listener);
      return () => disconnectListeners.delete(listener);
    },
    close(reason) {
      disconnect(disconnectError(reason ?? 'client closed the host connection'));
    },
  };
}

export async function connectHostWebSocket(url: string): Promise<HostTransportClient> {
  const Constructor = globalThis.WebSocket;
  if (typeof Constructor !== 'function')
    throw transportFailure('host/connect', 'the current runtime does not provide WebSocket');
  return createHostWebSocketClient(new Constructor(url) as unknown as HostSocketLike);
}

/** Attach one accepted process-side socket to an Engine host transport server. */
export function attachHostWebSocketServer(
  socket: HostSocketLike,
  server: HostTransportServer,
  options: HostTransportConnectOptions = {},
): () => void {
  let client: HostTransportClient;
  try {
    client = server.connect({ kind: 'websocket', ...options });
  } catch (error) {
    const failure = serializeError('host/connect', error);
    const offs = [
      addSocketListener(socket, 'message', (event) => {
        const msg = parseWire(event);
        if (msg?.kind !== 'request') return;
        sendWire(socket, {
          kind: 'response',
          id: msg.id,
          ok: false,
          error: failure,
          generation: 0,
        });
        socket.close(1013, 'Host admission rejected');
      }),
      addSocketListener(socket, 'close', () => dispose()),
      addSocketListener(socket, 'error', () => dispose()),
    ];
    function dispose() {
      for (const off of offs) off();
    }
    return dispose;
  }
  const pending = new Map<string, AbortController>();
  const subscriptions = new Map<string, () => void>();
  let disposed = false;
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    for (const off of offs) off();
    for (const c of pending.values()) c.abort();
    pending.clear();
    for (const unsub of subscriptions.values()) unsub();
    subscriptions.clear();
    client.close('host socket disconnected');
  };
  const offs = [
    addSocketListener(socket, 'message', (event) => {
      const msg = parseWire(event);
      if (msg === undefined || disposed) return;
      if (msg.kind === 'cancel') {
        pending.get(msg.id)?.abort();
        return;
      }
      if (msg.kind === 'subscribe') {
        subscriptions.get(msg.topic)?.();
        subscriptions.set(
          msg.topic,
          client.subscribe(msg.topic, (payload) => {
            if (!disposed) sendWire(socket, { kind: 'event', topic: msg.topic, payload });
          }),
        );
        return;
      }
      if (msg.kind === 'unsubscribe') {
        subscriptions.get(msg.topic)?.();
        subscriptions.delete(msg.topic);
        return;
      }
      if (msg.kind !== 'request') return;
      const controller = new AbortController();
      pending.set(msg.id, controller);
      void client
        .request(msg.service, msg.payload, {
          signal: controller.signal,
          ...(msg.generation === undefined ? {} : { generation: msg.generation }),
        })
        .then((value) => {
          if (!disposed)
            sendWire(socket, {
              kind: 'response',
              id: msg.id,
              ok: true,
              value,
              generation: client.generation,
            });
        })
        .catch((error) => {
          if (!disposed)
            sendWire(socket, {
              kind: 'response',
              id: msg.id,
              ok: false,
              error: serializeError(msg.service, error),
              generation: client.generation,
            });
        })
        .finally(() => pending.delete(msg.id));
    }),
    addSocketListener(socket, 'close', dispose),
    addSocketListener(socket, 'error', dispose),
  ];
  return dispose;
}
