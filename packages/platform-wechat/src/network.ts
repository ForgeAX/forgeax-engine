import { err, ok, type Result } from '@forgeax/engine-types';

/** Task-local API: global wx.onSocket* callbacks cannot isolate attachments. */
export interface WechatSocketTask {
  onOpen(listener: () => void): void;
  onMessage(listener: (event: { readonly data: string | ArrayBuffer }) => void): void;
  onError(listener: (cause: unknown) => void): void;
  onClose(listener: (event: { readonly code: number; readonly reason: string }) => void): void;
  send(options: {
    readonly data: ArrayBuffer;
    readonly success: () => void;
    readonly fail: (cause: unknown) => void;
  }): void;
  close(options: { readonly code: number; readonly fail: (cause: unknown) => void }): void;
}

export interface WechatSocketSource {
  connectSocket(options: {
    readonly url: string;
    readonly header?: Readonly<Record<string, string>>;
    readonly protocols?: readonly string[];
    readonly fail: (cause: unknown) => void;
  }): WechatSocketTask;
}

export type WechatSocketErrorCode =
  | 'connection-failed'
  | 'send-failed'
  | 'connection-closed'
  | 'already-closed';

export type WechatSocketErrorDetail =
  | { readonly code: 'connection-failed'; readonly address: string; readonly cause: string }
  | { readonly code: 'send-failed'; readonly attachmentId: number; readonly cause: string }
  | { readonly code: 'connection-closed'; readonly attachmentId: number }
  | { readonly code: 'already-closed'; readonly cause: string };

export class WechatSocketError extends Error {
  readonly code: WechatSocketErrorCode;
  readonly detail: WechatSocketErrorDetail;
  readonly expected: string;
  readonly hint: string;

  constructor(options: {
    readonly code: WechatSocketErrorCode;
    readonly detail: WechatSocketErrorDetail;
    readonly expected: string;
    readonly hint: string;
  }) {
    super(`${options.code}: ${options.hint}`);
    this.name = 'WechatSocketError';
    this.code = options.code;
    this.detail = options.detail;
    this.expected = options.expected;
    this.hint = options.hint;
  }
}

export function isWechatSocketError(value: unknown): value is WechatSocketError {
  return value instanceof WechatSocketError;
}

export interface WechatSocketCloseEvent {
  readonly attachmentId: number;
  readonly code: number;
  readonly reason: string;
  readonly error?: WechatSocketError;
}

export type WechatSocketEvent =
  | { readonly kind: 'open'; readonly attachmentId: number }
  | { readonly kind: 'message'; readonly attachmentId: number; readonly data: Uint8Array }
  | {
      readonly kind: 'close';
      readonly attachmentId: number;
      readonly code: number;
      readonly reason: string;
      readonly error?: WechatSocketError;
    };

export interface WechatSocketOptions {
  readonly header?: Readonly<Record<string, string>>;
  readonly protocols?: readonly string[];
  /** Incoming events and, independently, pending native send callbacks. Default 1024. */
  readonly maxQueuedEvents?: number;
  /** Unpolled incoming payload bytes. Default 8 MiB. */
  readonly maxQueuedBytes?: number;
  /** Bytes awaiting native send success/failure. Default 8 MiB. */
  readonly maxBufferedBytes?: number;
  /** Fired once when an opened attachment closes or fails, allowing callers to trigger reconnect. */
  readonly onClose?: (event: WechatSocketCloseEvent) => void;
}

export interface WechatSocket {
  readonly attachmentId: number;
  readonly state: 'open' | 'closed';
  readonly bufferedBytes: number;
  readonly pendingSends: number;
  readonly queuedBytes: number;
  poll(): WechatSocketEvent[];
  send(data: Uint8Array): Result<void, WechatSocketError>;
  close(code?: number): Result<void, WechatSocketError>;
}

export interface WechatSocketConnector {
  connect(signal: AbortSignal): Promise<Result<WechatSocket, WechatSocketError>>;
}

/**
 * Each connect creates one isolated SocketTask attachment with bounded queues
 * and late-callback fencing. Callers own reconnect policy and protocol framing.
 */
export function createWechatSocketConnector(
  wx: WechatSocketSource,
  url: string,
  options: WechatSocketOptions = {},
): WechatSocketConnector {
  let nextAttachmentId = 1;
  return {
    connect(signal) {
      const maxQueuedEvents = options.maxQueuedEvents ?? 1024;
      const maxQueuedBytes = options.maxQueuedBytes ?? 8 * 1024 * 1024;
      const maxBufferedBytes = options.maxBufferedBytes ?? 8 * 1024 * 1024;
      for (const [name, value] of Object.entries({
        maxQueuedEvents,
        maxQueuedBytes,
        maxBufferedBytes,
      })) {
        if (!Number.isSafeInteger(value) || value < 1)
          return Promise.resolve(
            err(connectionFailure(url, `${name} must be a positive safe integer`)),
          );
      }
      if (signal.aborted)
        return Promise.resolve(err(connectionFailure(url, signal.reason ?? 'Connection aborted')));
      if (typeof wx?.connectSocket !== 'function')
        return Promise.resolve(err(connectionFailure(url, 'wx.connectSocket is unavailable')));

      const attachmentId = nextAttachmentId++;
      return new Promise<Result<WechatSocket, WechatSocketError>>((resolve) => {
        let state: 'connecting' | 'open' | 'remote-closed' | 'locally-closed' = 'connecting';
        let socket: WechatSocketTask | undefined;
        let terminalError: WechatSocketError | undefined;
        const events: WechatSocketEvent[] = [];
        let queuedBytes = 0;
        let pendingBytes = 0;
        let pendingSends = 0;
        let subscribing = true;
        let opened = false;

        const closed = () => state === 'remote-closed' || state === 'locally-closed';
        const closeTask = (code = 1000) => {
          try {
            socket?.close({
              code,
              fail: (cause) => {
                if (state === 'locally-closed') terminalError = alreadyClosed(cause);
              },
            });
          } catch (cause) {
            if (state === 'locally-closed') terminalError = alreadyClosed(cause);
          }
        };
        const retire = (
          failure: WechatSocketError,
          closeNative = true,
          closeInfo: { readonly code: number; readonly reason: string } = {
            code: 1000,
            reason: '',
          },
          notifyClose = true,
        ) => {
          if (closed()) return;
          const connecting = state === 'connecting';
          state = 'remote-closed';
          terminalError = failure;
          signal.removeEventListener('abort', abort);
          pendingBytes = pendingSends = 0;
          if (connecting) {
            resolve(err(failure));
          } else {
            const closeEvent: WechatSocketCloseEvent = {
              attachmentId,
              code: closeInfo.code,
              reason: closeInfo.reason,
              error: failure,
            };
            events.push({ kind: 'close', ...closeEvent });
            if (notifyClose) options.onClose?.(closeEvent);
          }
          if (closeNative) closeTask(closeInfo.code);
        };
        const abort = () => {
          if (state === 'connecting')
            retire(connectionFailure(url, signal.reason ?? 'Connection aborted'));
        };
        const connection: WechatSocket = {
          attachmentId,
          get state() {
            return state === 'open' ? 'open' : 'closed';
          },
          get bufferedBytes() {
            return pendingBytes;
          },
          get pendingSends() {
            return pendingSends;
          },
          get queuedBytes() {
            return queuedBytes;
          },
          poll() {
            queuedBytes = 0;
            return events.splice(0);
          },
          send(data) {
            if (terminalError) return err(terminalError);
            if (
              pendingSends >= maxQueuedEvents ||
              pendingBytes + data.byteLength > maxBufferedBytes
            )
              return err(
                sendFailure(
                  attachmentId,
                  'Native send buffer limit exceeded; wait for sends to complete',
                ),
              );
            // Snapshot exactly this view: native callbacks may outlive the caller's buffer.
            const bytes = new Uint8Array(data).buffer;
            pendingBytes += bytes.byteLength;
            pendingSends++;
            let settled = false;
            const complete = (failure?: WechatSocketError) => {
              if (settled) return;
              settled = true;
              if (state !== 'open') return;
              pendingBytes -= bytes.byteLength;
              pendingSends--;
              if (failure) retire(failure);
            };
            try {
              socket?.send({
                data: bytes,
                success: () => complete(),
                fail: (cause) => complete(sendFailure(attachmentId, cause)),
              });
            } catch (cause) {
              complete(sendFailure(attachmentId, cause));
            }
            return terminalError ? err(terminalError) : ok(undefined);
          },
          close(code = 1000) {
            if (closed())
              return err(
                terminalError?.code === 'already-closed' ? terminalError : alreadyClosed(),
              );
            const failure = alreadyClosed();
            events.length = 0;
            queuedBytes = 0;
            retire(failure, false, { code, reason: 'closed locally' }, true);
            state = 'locally-closed';
            closeTask(code);
            return terminalError && terminalError !== failure ? err(terminalError) : ok(undefined);
          },
        };
        const admit = () => {
          if (closed()) {
            // Some native hosts cannot cancel before open. A late open never revives it.
            closeTask();
            return;
          }
          if (state !== 'connecting') return;
          opened = true;
          if (subscribing) return;
          state = 'open';
          signal.removeEventListener('abort', abort);
          events.push({ kind: 'open', attachmentId });
          resolve(ok(connection));
        };
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) {
          abort();
          return;
        }
        try {
          socket = wx.connectSocket({
            url,
            ...(options.header ? { header: options.header } : {}),
            ...(options.protocols ? { protocols: options.protocols } : {}),
            fail: (cause) => retire(connectionFailure(url, cause)),
          });
          socket.onOpen(admit);
          socket.onError((cause) => retire(connectionFailure(url, cause)));
          socket.onClose(({ code, reason }) => {
            retire(
              state === 'connecting'
                ? connectionFailure(url, `Socket closed before open (${code}): ${reason}`)
                : connectionClosed(attachmentId),
              false,
              { code, reason },
            );
          });
          socket.onMessage(({ data }) => {
            if (state !== 'open') return;
            if (!(data instanceof ArrayBuffer)) {
              retire(connectionFailure(url, 'SocketTask received a non-binary message'));
              return;
            }
            if (
              events.length >= maxQueuedEvents ||
              queuedBytes + data.byteLength > maxQueuedBytes
            ) {
              retire(connectionFailure(url, 'SocketTask incoming queue limit exceeded'));
              return;
            }
            queuedBytes += data.byteLength;
            events.push({ kind: 'message', attachmentId, data: new Uint8Array(data).slice() });
          });
          subscribing = false;
          if (closed()) closeTask();
          else if (signal.aborted) abort();
          else if (opened) admit();
        } catch (cause) {
          if (closed()) closeTask();
          else retire(connectionFailure(url, cause));
        }
      });
    },
  };
}

function nativeCause(cause: unknown): string {
  if (cause instanceof Error) return cause.message;
  if (typeof cause === 'string') return cause;
  if (cause && typeof cause === 'object' && 'errMsg' in cause) return String(cause.errMsg);
  return String(cause);
}

const connectionFailure = (address: string, cause: unknown) =>
  new WechatSocketError({
    code: 'connection-failed',
    detail: { code: 'connection-failed', address, cause: nativeCause(cause) },
    expected: 'an open WeChat SocketTask connection',
    hint: 'inspect the native socket error and reconnect with a fresh attachment',
  });

const sendFailure = (attachmentId: number, cause: unknown) =>
  new WechatSocketError({
    code: 'send-failed',
    detail: { code: 'send-failed', attachmentId, cause: nativeCause(cause) },
    expected: 'an open SocketTask within native send buffer bounds',
    hint: 'wait for pending native sends to settle or reconnect after send failure',
  });

const connectionClosed = (attachmentId: number) =>
  new WechatSocketError({
    code: 'connection-closed',
    detail: { code: 'connection-closed', attachmentId },
    expected: 'an open WeChat SocketTask attachment',
    hint: 'open a replacement attachment through the connector',
  });

const alreadyClosed = (cause: unknown = 'Socket attachment is closed') =>
  new WechatSocketError({
    code: 'already-closed',
    detail: { code: 'already-closed', cause: nativeCause(cause) },
    expected: 'an unclosed WeChat SocketTask attachment',
    hint: 'do not reuse or close an already retired SocketTask attachment',
  });
