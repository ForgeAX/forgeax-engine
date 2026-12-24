import { err, ok, type Result } from '@forgeax/engine-types';
import { SnakeSyncError } from './protocol';

export type SnakeSocketEvent =
  | { readonly kind: 'open' }
  | { readonly kind: 'message'; readonly data: Uint8Array }
  | { readonly kind: 'close'; readonly reason?: string };

export interface SnakeSocket {
  poll(): SnakeSocketEvent[];
  send(data: Uint8Array): Result<void, SnakeSyncError>;
  close(): void;
}

export interface SnakeSocketConnector {
  connect(signal: AbortSignal): Promise<Result<SnakeSocket, SnakeSyncError>>;
}

export type SnakeServerEvent =
  | { readonly kind: 'peer-connected'; readonly connectionId: number }
  | { readonly kind: 'peer-disconnected'; readonly connectionId: number }
  | { readonly kind: 'message'; readonly connectionId: number; readonly data: Uint8Array };

export interface SnakeServerTransport {
  poll(): SnakeServerEvent[];
  send(connectionId: number, data: Uint8Array): Result<void, SnakeSyncError>;
  disconnect(connectionId: number): void;
  close(): void;
}

export interface WebSocketTransportLimits {
  readonly maxQueuedEvents?: number;
  readonly maxQueuedBytes?: number;
}

const DEFAULT_MAX_QUEUED_EVENTS = 256;
const DEFAULT_MAX_QUEUED_BYTES = 1024 * 1024;

function connectionFailed(url: string, cause: unknown): SnakeSyncError {
  return new SnakeSyncError({
    code: 'connection-failed',
    expected: 'an open binary WebSocket connection',
    hint: `could not connect to ${url}: ${cause instanceof Error ? cause.message : String(cause)}`,
    detail: { url, cause: cause instanceof Error ? cause.message : String(cause) },
  });
}

function sendFailed(cause: unknown): SnakeSyncError {
  return new SnakeSyncError({
    code: 'send-failed',
    expected: 'an open WebSocket connection',
    hint: cause instanceof Error ? cause.message : String(cause),
    detail: { cause: cause instanceof Error ? cause.message : String(cause) },
  });
}

function connectionClosed(reason = 'socket closed'): SnakeSyncError {
  return new SnakeSyncError({
    code: 'connection-closed',
    expected: 'an open WebSocket connection',
    hint: reason,
    detail: { reason },
  });
}

/** Ordinary WHATWG WebSocket connector for browser and Node clients. */
export function createWebSocketSnakeConnector(
  url: string,
  limits: WebSocketTransportLimits = {},
): SnakeSocketConnector {
  const maxQueuedEvents = limits.maxQueuedEvents ?? DEFAULT_MAX_QUEUED_EVENTS;
  const maxQueuedBytes = limits.maxQueuedBytes ?? DEFAULT_MAX_QUEUED_BYTES;
  return {
    connect(signal) {
      if (signal.aborted) {
        return Promise.resolve(err(connectionFailed(url, signal.reason ?? 'connection aborted')));
      }
      return new Promise<Result<SnakeSocket, SnakeSyncError>>((resolve) => {
        let state: 'connecting' | 'open' | 'closed' = 'connecting';
        let terminalError: SnakeSyncError | undefined;
        let queuedBytes = 0;
        const events: SnakeSocketEvent[] = [];
        let ws: WebSocket;
        try {
          ws = new WebSocket(url);
          ws.binaryType = 'arraybuffer';
        } catch (cause) {
          resolve(err(connectionFailed(url, cause)));
          return;
        }

        const finishClosed = (error: SnakeSyncError, emitClose = true) => {
          if (state === 'closed') return;
          const wasConnecting = state === 'connecting';
          state = 'closed';
          terminalError = error;
          signal.removeEventListener('abort', onAbort);
          if (wasConnecting) resolve(err(error));
          else if (emitClose) events.push({ kind: 'close', reason: error.hint });
          try {
            if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
              ws.close(1000);
            }
          } catch {
            // Socket already shutting down.
          }
        };

        const onAbort = () => finishClosed(connectionFailed(url, signal.reason ?? 'aborted'));
        signal.addEventListener('abort', onAbort, { once: true });

        const socket: SnakeSocket = {
          poll() {
            queuedBytes = 0;
            return events.splice(0);
          },
          send(data) {
            if (state !== 'open') return err(terminalError ?? connectionClosed());
            try {
              ws.send(new Uint8Array(data));
              return ok(undefined);
            } catch (cause) {
              const failure = sendFailed(cause);
              finishClosed(failure);
              return err(failure);
            }
          },
          close() {
            finishClosed(
              new SnakeSyncError({
                code: 'already-closed',
                expected: 'an open socket',
                hint: 'socket closed locally',
              }),
              true,
            );
          },
        };

        ws.addEventListener('open', () => {
          if (state !== 'connecting') return;
          state = 'open';
          signal.removeEventListener('abort', onAbort);
          events.push({ kind: 'open' });
          resolve(ok(socket));
        });

        ws.addEventListener('message', (event) => {
          if (state !== 'open') return;
          if (!(event.data instanceof ArrayBuffer)) {
            finishClosed(connectionFailed(url, 'received non-binary WebSocket frame'));
            return;
          }
          if (
            events.length >= maxQueuedEvents ||
            queuedBytes + event.data.byteLength > maxQueuedBytes
          ) {
            finishClosed(connectionFailed(url, 'incoming WebSocket queue limit exceeded'));
            return;
          }
          queuedBytes += event.data.byteLength;
          events.push({ kind: 'message', data: new Uint8Array(event.data).slice() });
        });

        ws.addEventListener('error', () => {
          finishClosed(connectionFailed(url, 'WebSocket error'));
        });

        ws.addEventListener('close', (event) => {
          finishClosed(
            state === 'connecting'
              ? connectionFailed(url, `closed before open (${event.code})`)
              : connectionClosed(event.reason || `closed (${event.code})`),
          );
        });
      });
    },
  };
}

/** Deterministic in-memory socket pair for headless tests. */
export function createMemorySocketPair(): readonly [SnakeSocket, SnakeSocket] {
  const leftQueue: SnakeSocketEvent[] = [{ kind: 'open' }];
  const rightQueue: SnakeSocketEvent[] = [{ kind: 'open' }];
  let closed = false;

  const makeSide = (inbox: SnakeSocketEvent[], outbox: SnakeSocketEvent[]): SnakeSocket => ({
    poll: () => inbox.splice(0),
    send(data) {
      if (closed) return err(connectionClosed('memory socket closed'));
      outbox.push({ kind: 'message', data: new Uint8Array(data) });
      return ok(undefined);
    },
    close() {
      if (closed) return;
      closed = true;
      leftQueue.push({ kind: 'close', reason: 'closed' });
      rightQueue.push({ kind: 'close', reason: 'closed' });
    },
  });

  return [makeSide(leftQueue, rightQueue), makeSide(rightQueue, leftQueue)] as const;
}
