import { err, ok, type Result } from '@forgeax/engine-types';
import { EndpointError } from '../endpoint/errors.js';
import type { EndpointEvent, NetEndpoint, NetEndpointConnector, PeerId } from '../index.js';
import {
  BoundedEventQueue,
  DEFAULT_MAX_QUEUED_BYTES,
  DEFAULT_MAX_QUEUED_EVENTS,
} from './event-queue';

export const normalizeCause = (cause: unknown): string =>
  cause instanceof Error
    ? cause.message
    : typeof cause === 'string'
      ? cause
      : 'WebSocket operation failed without a platform error message.';

export const connectionFailed = (address: string, cause: unknown): Result<never, EndpointError> =>
  err(
    new EndpointError({
      code: 'connection-failed',
      detail: { address, cause: normalizeCause(cause) },
    }),
  );

export const alreadyClosed = (
  cause = 'The WebSocket endpoint is closed.',
): Result<never, EndpointError> =>
  err(new EndpointError({ code: 'already-closed', detail: { cause } }));

export const connectionClosed = (peerId: PeerId): Result<never, EndpointError> =>
  err(new EndpointError({ code: 'connection-closed', detail: { peerId } }));

export const peerNotFound = (peerId: PeerId): Result<never, EndpointError> =>
  err(new EndpointError({ code: 'peer-not-found', detail: { peerId } }));

export const sendFailed = (peerId: PeerId, cause: unknown): Result<never, EndpointError> =>
  err(new EndpointError({ code: 'send-failed', detail: { peerId, cause: normalizeCause(cause) } }));

export type ConnectWebSocketClientEndpointOptions = Pick<
  WebSocketClientCoreOptions,
  'maxQueuedEvents'
>;

export function createWebSocketConnectorAdapter(
  runtime: {
    readonly WebSocket: WebSocketConstructor;
    readonly toBytes: WebSocketClientCoreOptions['toBytes'];
  },
  url: string,
  options: ConnectWebSocketClientEndpointOptions = {},
): NetEndpointConnector {
  let nextPeerId = 1;
  return {
    connect: (signal) =>
      createWebSocketClientEndpoint(runtime.WebSocket, {
        ...options,
        url,
        peerId: nextPeerId++ as PeerId,
        signal,
        toBytes: runtime.toBytes,
      }),
  };
}

export interface WebSocketLike {
  readonly CONNECTING: number;
  readonly OPEN: number;
  readonly CLOSING: number;
  readonly CLOSED: number;
  readonly readyState: number;
  readonly bufferedAmount?: number;
  binaryType?: string;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: unknown) => void) | null;
  send(data: Uint8Array): void;
  close(): void;
}

export interface WebSocketConstructor {
  new (url: string): WebSocketLike;
}

export interface WebSocketClientCoreOptions {
  readonly url: string;
  readonly maxQueuedEvents?: number | undefined;
  readonly peerId?: PeerId;
  readonly signal?: AbortSignal;
  readonly toBytes: (data: unknown) => Uint8Array | Promise<Uint8Array | undefined> | undefined;
}

type ClientState = 'connecting' | 'open' | 'failed' | 'remote-closed' | 'locally-closed';

const CLIENT_PEER_ID = 1 as PeerId;

export function createWebSocketClientEndpoint(
  WebSocket: WebSocketConstructor,
  options: WebSocketClientCoreOptions,
): Promise<Result<NetEndpoint, EndpointError>> {
  return new Promise((resolve) => {
    const clientPeerId = options.peerId ?? CLIENT_PEER_ID;
    const signal = options.signal ?? new AbortController().signal;
    if (signal.aborted) {
      resolve(connectionFailed(options.url, 'WebSocket connection aborted.'));
      return;
    }

    let queue: BoundedEventQueue;
    try {
      queue = new BoundedEventQueue(options.maxQueuedEvents ?? DEFAULT_MAX_QUEUED_EVENTS);
    } catch (cause) {
      resolve(connectionFailed(options.url, cause));
      return;
    }

    let socket: WebSocketLike;
    try {
      socket = new WebSocket(options.url);
    } catch (cause) {
      resolve(connectionFailed(options.url, cause));
      return;
    }

    let terminalEvent: EndpointEvent | undefined;
    let state: ClientState = 'connecting';
    const closed = (): boolean => state !== 'connecting' && state !== 'open';
    let messageTail = Promise.resolve();
    let pendingMessages = 0;
    let pendingBytes = 0;

    const removeAbortListener = (): void => {
      signal.removeEventListener('abort', abortPendingConnection);
    };

    const releaseSocket = (): void => {
      removeAbortListener();
      socket.onopen = null;
      socket.onmessage = null;
      socket.onclose = null;
      // Node ws can emit an asynchronous error while closing a connecting
      // socket. Keep a capture-free sink after releasing endpoint callbacks.
      socket.onerror = () => {};
      if (socket.readyState !== socket.CLOSED && socket.readyState !== socket.CLOSING) {
        try {
          socket.close();
        } catch {
          /* Platform retirement is best effort. */
        }
      }
    };

    const failConnection = (cause: unknown): void => {
      if (state !== 'connecting') return;
      state = 'failed';
      releaseSocket();
      resolve(connectionFailed(options.url, cause));
    };
    const abortPendingConnection = (): void => failConnection('WebSocket connection aborted.');

    signal.addEventListener('abort', abortPendingConnection, { once: true });
    if (signal.aborted) {
      abortPendingConnection();
      return;
    }

    const disconnect = (
      reason: string,
      terminal: 'remote-closed' | 'locally-closed' = 'remote-closed',
    ): void => {
      if (closed()) return;
      state = terminal;
      queue.close(reason);
      terminalEvent = { kind: 'peer-disconnected', peerId: clientPeerId };
      releaseSocket();
    };

    try {
      socket.binaryType = 'arraybuffer';
    } catch (cause) {
      failConnection(cause);
      return;
    }

    const endpoint: NetEndpoint = {
      poll: () => {
        const events = queue.drain();
        if (terminalEvent !== undefined) {
          events.push(terminalEvent);
          terminalEvent = undefined;
        }
        return events;
      },
      send: (peerId, data) => {
        if (closed())
          return state === 'locally-closed' ? alreadyClosed() : connectionClosed(peerId);
        if (peerId !== clientPeerId) return peerNotFound(peerId);
        if (socket.readyState !== socket.OPEN) return connectionClosed(peerId);
        try {
          if ((socket.bufferedAmount ?? 0) + data.byteLength > DEFAULT_MAX_QUEUED_BYTES)
            throw new Error('send buffer limit exceeded; retry after the socket drains');
          socket.send(data);
          return ok(undefined);
        } catch (cause) {
          return sendFailed(peerId, cause);
        }
      },
      disconnect: (peerId) => {
        if (peerId !== clientPeerId) return peerNotFound(peerId);
        if (closed()) return connectionClosed(peerId);
        disconnect('Peer disconnect requested.');
        return ok(undefined);
      },
      close: () => {
        if (closed()) return alreadyClosed('The WebSocket endpoint is already closed.');
        disconnect('Endpoint close requested.', 'locally-closed');
        return ok(undefined);
      },
    };

    socket.onopen = () => {
      if (state !== 'connecting') return;
      removeAbortListener();
      state = 'open';
      queue.enqueue({ kind: 'peer-connected', peerId: clientPeerId });
      resolve(ok(endpoint));
    };
    socket.onmessage = ({ data }) => {
      if (closed() || queue.closed) return;
      const byteLength =
        data instanceof ArrayBuffer || ArrayBuffer.isView(data)
          ? data.byteLength
          : typeof Blob !== 'undefined' && data instanceof Blob
            ? data.size
            : 0;
      if (
        pendingMessages >= queue.maxQueuedEvents ||
        pendingBytes + byteLength > queue.maxQueuedBytes
      ) {
        disconnect('Message conversion queue overflow.');
        return;
      }
      pendingMessages += 1;
      pendingBytes += byteLength;
      // Blob.arrayBuffer() is asynchronous. Serialize conversion so that
      // ordered WebSocket messages retain their wire order after decoding.
      messageTail = messageTail
        .then(async () => {
          if (closed() || queue.closed) return;
          const bytes = await options.toBytes(data);
          if (!bytes || closed()) return;
          if (!queue.enqueue({ kind: 'message', peerId: clientPeerId, data: bytes })) {
            disconnect(queue.disconnectReason ?? 'Message queue overflow.');
          }
        })
        .catch(() => undefined)
        .finally(() => {
          pendingMessages -= 1;
          pendingBytes -= byteLength;
        });
    };
    socket.onerror = (cause) => {
      if (state === 'open') disconnect(`WebSocket error: ${normalizeCause(cause)}`);
      else failConnection(cause);
    };
    socket.onclose = (cause) => {
      if (state === 'connecting') failConnection(cause);
      else disconnect(`WebSocket closed: ${normalizeCause(cause)}`);
    };
  });
}
