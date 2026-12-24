/// <reference types="node" />
import { describe, expect, it, vi } from 'vitest';
import {
  createWechatSocketConnector,
  isWechatSocketError,
  type WechatSocket,
  type WechatSocketCloseEvent,
  type WechatSocketEvent,
  type WechatSocketOptions,
  type WechatSocketSource,
  type WechatSocketTask,
} from '../network.js';
import {
  type LocalWsEvent,
  type LocalWsServer,
  startLocalWsServer,
} from './support/local-ws-server.js';

function nativeTask() {
  let open = () => {};
  let message = (_event: { data: string | ArrayBuffer }) => {};
  let error = (_cause: unknown) => {};
  let close = (_event: { code: number; reason: string }) => {};
  const send = vi.fn<WechatSocketTask['send']>();
  const stop = vi.fn<WechatSocketTask['close']>();
  const task: WechatSocketTask = {
    onOpen: (listener) => {
      open = listener;
    },
    onMessage: (listener) => {
      message = listener;
    },
    onError: (listener) => {
      error = listener;
    },
    onClose: (listener) => {
      close = listener;
    },
    send,
    close: stop,
  };
  return {
    task,
    send,
    stop,
    open: () => open(),
    message: (data: string | ArrayBuffer) => message({ data }),
    error: (cause: unknown) => error(cause),
    close: (code = 1000, reason = 'server closed') => close({ code, reason }),
  };
}

async function connected(options: WechatSocketOptions = {}) {
  const native = nativeTask();
  const source = { connectSocket: vi.fn(() => native.task) };
  const signal = new AbortController();
  const remove = vi.spyOn(signal.signal, 'removeEventListener');
  const pending = createWechatSocketConnector(source, 'wss://game.example', options).connect(
    signal.signal,
  );
  native.open();
  const socket = (await pending).unwrap();
  const event = socket.poll()[0];
  if (event?.kind !== 'open') throw new Error('Missing open event');
  expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
  return { native, source, signal, socket, attachmentId: event.attachmentId };
}

describe('native SocketTask host transport', () => {
  it('closes once, notifies onClose callback once, and fences every late native callback', async () => {
    const closeEvents: WechatSocketCloseEvent[] = [];
    const { native, socket, attachmentId } = await connected({
      onClose: (event) => closeEvents.push(event),
    });
    expect(socket.state).toBe('open');
    expect(socket.send(Uint8Array.of(1)).ok).toBe(true);
    const outgoing = native.send.mock.calls[0]?.[0];
    expect(socket.close().ok).toBe(true);
    expect(socket.state).toBe('closed');
    native.message(Uint8Array.of(2).buffer);
    native.close();
    native.error({ errMsg: 'late error' });
    outgoing?.fail({ errMsg: 'late send' });
    expect(closeEvents).toHaveLength(1);
    expect(closeEvents[0]).toMatchObject({ attachmentId, code: 1000 });
    expect(socket.poll()).toEqual([
      expect.objectContaining({ kind: 'close', attachmentId, code: 1000 }),
    ]);
    expect(socket.poll()).toEqual([]);
    const sendAfterClose = socket.send(Uint8Array.of(3));
    expect(sendAfterClose).toMatchObject({
      ok: false,
      error: { code: 'already-closed' },
    });
    expect(sendAfterClose.ok ? false : isWechatSocketError(sendAfterClose.error)).toBe(true);
    expect(socket.close()).toMatchObject({
      ok: false,
      error: { code: 'already-closed' },
    });
    expect(native.stop).toHaveBeenCalledTimes(1);
  });

  it('keeps exact owned binary slices, order, and attachment identity without browser WebSocket', async () => {
    const { native, source, socket, attachmentId, signal } = await connected({
      header: { Authorization: 'game-session' },
      protocols: ['game-v1'],
    });
    expect(source.connectSocket).toHaveBeenCalledWith({
      url: 'wss://game.example',
      header: { Authorization: 'game-session' },
      protocols: ['game-v1'],
      fail: expect.any(Function),
    });
    const original = Uint8Array.of(9, 1, 2, 9);
    expect(socket.send(original.subarray(1, 3)).ok).toBe(true);
    original.fill(8);
    const outgoing = native.send.mock.calls[0]?.[0];
    expect(new Uint8Array(outgoing?.data ?? new ArrayBuffer(0))).toEqual(Uint8Array.of(1, 2));
    const incoming = Uint8Array.of(3, 4);
    native.message(incoming.buffer);
    incoming.fill(8);
    native.message(Uint8Array.of(5).buffer);
    expect(socket.queuedBytes).toBe(3);
    expect(socket.poll()).toEqual([
      { kind: 'message', attachmentId, data: Uint8Array.of(3, 4) },
      { kind: 'message', attachmentId, data: Uint8Array.of(5) },
    ]);
    expect(socket.queuedBytes).toBe(0);
    signal.abort(); // The signal cancels connection attempts, not accepted attachments.
    expect(native.stop).not.toHaveBeenCalled();
    expect(socket.close().ok).toBe(true);
    native.message(Uint8Array.of(6).buffer);
    native.error({ errMsg: 'late' });
    native.close();
    outgoing?.fail({ errMsg: 'late send' });
    expect(socket.poll()).toEqual([expect.objectContaining({ kind: 'close', attachmentId })]);
    expect(socket.poll()).toEqual([]);
    expect(native.stop).toHaveBeenCalledTimes(1);
  });

  it.each([
    'maxQueuedEvents',
    'maxQueuedBytes',
    'maxBufferedBytes',
  ] as const)('rejects invalid %s before touching the native host', async (name) => {
    const source = { connectSocket: vi.fn() };
    for (const value of [0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      const result = await createWechatSocketConnector(source, 'wss://game.example', {
        [name]: value,
      }).connect(new AbortController().signal);
      expect(result).toMatchObject({
        ok: false,
        error: {
          code: 'connection-failed',
          detail: { cause: `${name} must be a positive safe integer` },
        },
      });
    }
    expect(source.connectSocket).not.toHaveBeenCalled();
  });

  it('preserves missing capability, native startup and partial registration failures', async () => {
    const signal = new AbortController().signal;
    expect(
      await createWechatSocketConnector({} as WechatSocketSource, 'wss://game.example').connect(
        signal,
      ),
    ).toMatchObject({
      ok: false,
      error: { code: 'connection-failed', detail: { cause: 'wx.connectSocket is unavailable' } },
    });
    const cause = { errMsg: 'connectSocket:fail forbidden domain', errno: 42 };
    expect(
      await createWechatSocketConnector(
        {
          connectSocket: () => {
            throw cause;
          },
        },
        'wss://game.example',
      ).connect(signal),
    ).toMatchObject({
      ok: false,
      error: { code: 'connection-failed', detail: { cause: cause.errMsg } },
    });
    const native = nativeTask();
    native.task.onMessage = () => {
      throw new Error('registration failed');
    };
    expect(
      await createWechatSocketConnector(
        { connectSocket: () => native.task },
        'wss://game.example',
      ).connect(signal),
    ).toMatchObject({ ok: false, error: { detail: { cause: 'registration failed' } } });
    expect(native.stop).toHaveBeenCalledTimes(1);
    native.open();
    expect(native.stop).toHaveBeenCalledTimes(2);
  });

  it('cancels pending attempts, fences a late open, and gives replacements distinct attachment ids', async () => {
    const attempts: ReturnType<typeof nativeTask>[] = [];
    const source: WechatSocketSource = {
      connectSocket: () => {
        const item = nativeTask();
        attempts.push(item);
        return item.task;
      },
    };
    const connector = createWechatSocketConnector(source, 'wss://game.example');
    const early = new AbortController();
    early.abort(new Error('not needed'));
    expect(await connector.connect(early.signal)).toMatchObject({
      ok: false,
      error: { detail: { cause: 'not needed' } },
    });
    expect(attempts).toHaveLength(0);
    const signal = new AbortController();
    const pending = connector.connect(signal.signal);
    const stale = attempts[0];
    signal.abort(new Error('generation retired'));
    expect(await pending).toMatchObject({
      ok: false,
      error: { code: 'connection-failed', detail: { cause: 'generation retired' } },
    });
    stale?.open();
    stale?.message(Uint8Array.of(1).buffer);
    expect(stale?.stop).toHaveBeenCalledTimes(2);
    const firstPending = connector.connect(new AbortController().signal);
    attempts[1]?.open();
    const first = (await firstPending).unwrap();
    const secondPending = connector.connect(new AbortController().signal);
    attempts[2]?.open();
    const second = (await secondPending).unwrap();
    expect(second.attachmentId).not.toBe(first.attachmentId);
    first.close();
    expect(attempts[2]?.stop).not.toHaveBeenCalled();
    second.close();
  });

  it.each([
    'open',
    'fail',
  ] as const)('rolls back partial startup even after a synchronous native %s callback', async (mode) => {
    const native = nativeTask();
    native.task.onMessage = () => {
      throw new Error('listener unavailable');
    };
    if (mode === 'open') native.task.onOpen = (callback) => callback();
    const result = await createWechatSocketConnector(
      {
        connectSocket: (options) => {
          if (mode === 'fail') options.fail({ errMsg: 'native creation failed' });
          return native.task;
        },
      },
      'wss://game.example',
    ).connect(new AbortController().signal);
    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'connection-failed',
        detail: {
          cause: mode === 'open' ? 'listener unavailable' : 'native creation failed',
        },
      },
    });
    expect(native.stop).toHaveBeenCalledTimes(1);
  });

  it.each([
    'error',
    'close',
    'fail',
  ] as const)('settles native %s before open once and removes cancellation lease', async (kind) => {
    const native = nativeTask();
    let fail = (_cause: unknown) => {};
    const signal = new AbortController();
    const remove = vi.spyOn(signal.signal, 'removeEventListener');
    const pending = createWechatSocketConnector(
      {
        connectSocket: (options) => {
          fail = options.fail;
          return native.task;
        },
      },
      'wss://game.example',
    ).connect(signal.signal);
    if (kind === 'fail') fail({ errMsg: 'native refused' });
    else if (kind === 'error') native.error({ errMsg: 'native refused' });
    else native.close();
    expect(await pending).toMatchObject({ ok: false, error: { code: 'connection-failed' } });
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
    signal.abort();
    native.open();
  });

  it('bounds pending bytes and zero-byte sends, releasing capacity once per native completion', async () => {
    const { native, socket } = await connected({ maxQueuedEvents: 2, maxBufferedBytes: 3 });
    expect(socket.send(Uint8Array.of(1, 2)).ok).toBe(true);
    expect(socket.bufferedBytes).toBe(2);
    expect(socket.pendingSends).toBe(1);
    expect(socket.send(Uint8Array.of(3, 4))).toMatchObject({
      ok: false,
      error: { code: 'send-failed' },
    });
    expect(native.send).toHaveBeenCalledTimes(1);
    const first = native.send.mock.calls[0]?.[0];
    first?.success();
    first?.success();
    first?.fail({ errMsg: 'duplicate completion' });
    expect(socket.bufferedBytes).toBe(0);
    expect(socket.pendingSends).toBe(0);
    expect(socket.send(new Uint8Array()).ok).toBe(true);
    expect(socket.send(new Uint8Array()).ok).toBe(true);
    expect(socket.send(new Uint8Array())).toMatchObject({
      ok: false,
      error: { code: 'send-failed' },
    });
    expect(native.stop).not.toHaveBeenCalled();
    socket.close();
  });

  it.each([
    'throw',
    'sync',
    'async',
  ] as const)('retains a native send %s failure and closes exactly once', async (mode) => {
    const closeEvents: WechatSocketCloseEvent[] = [];
    const { native, socket, attachmentId } = await connected({
      onClose: (event) => closeEvents.push(event),
    });
    const cause = { errMsg: 'sendSocketMessage:fail network down' };
    if (mode === 'throw')
      native.send.mockImplementation(() => {
        throw cause;
      });
    if (mode === 'sync') native.send.mockImplementation((options) => options.fail(cause));
    const result = socket.send(Uint8Array.of(1));
    if (mode === 'async') {
      expect(result.ok).toBe(true);
      native.send.mock.calls[0]?.[0].fail(cause);
    } else
      expect(result).toMatchObject({
        ok: false,
        error: { code: 'send-failed', detail: { cause: cause.errMsg } },
      });
    native.close();
    native.error({ errMsg: 'later error' });
    expect(closeEvents).toHaveLength(1);
    expect(socket.poll()).toEqual([expect.objectContaining({ kind: 'close', attachmentId })]);
    expect(socket.send(Uint8Array.of(2))).toMatchObject({
      ok: false,
      error: { code: 'send-failed', detail: { cause: cause.errMsg } },
    });
    expect(native.stop).toHaveBeenCalledTimes(1);
  });

  it.each([
    'events',
    'bytes',
    'text',
  ] as const)('fails closed on incoming %s violations while retaining accepted messages', async (mode) => {
    const { native, socket, attachmentId } = await connected({
      maxQueuedEvents: mode === 'events' ? 1 : 8,
      maxQueuedBytes: 2,
    });
    native.message(Uint8Array.of(1).buffer);
    native.message(
      mode === 'text' ? 'not binary' : new Uint8Array(mode === 'bytes' ? 3 : 1).buffer,
    );
    native.message(Uint8Array.of(9).buffer);
    native.close();
    expect(socket.poll()).toEqual([
      { kind: 'message', attachmentId, data: Uint8Array.of(1) },
      expect.objectContaining({ kind: 'close', attachmentId }),
    ]);
    expect(socket.poll()).toEqual([]);
    expect(native.stop).toHaveBeenCalledTimes(1);
    expect(socket.send(Uint8Array.of(1))).toMatchObject({
      ok: false,
      error: { code: 'connection-failed' },
    });
  });

  it('reports remote closure and native close failures without resurrecting the attachment', async () => {
    const closeEvents: WechatSocketCloseEvent[] = [];
    const remote = await connected({ onClose: (event) => closeEvents.push(event) });
    remote.native.close(1001, 'server restarting');
    expect(closeEvents).toHaveLength(1);
    expect(closeEvents[0]).toMatchObject({
      attachmentId: remote.attachmentId,
      code: 1001,
      reason: 'server restarting',
    });
    expect(remote.socket.poll()).toEqual([
      expect.objectContaining({
        kind: 'close',
        attachmentId: remote.attachmentId,
        code: 1001,
        reason: 'server restarting',
      }),
    ]);
    expect(remote.socket.send(new Uint8Array())).toMatchObject({
      ok: false,
      error: { code: 'connection-closed' },
    });
    const local = await connected();
    local.native.message(Uint8Array.of(1).buffer);
    local.native.stop.mockImplementation((options) =>
      options.fail({ errMsg: 'closeSocket:fail native failure' }),
    );
    expect(local.socket.close()).toMatchObject({
      ok: false,
      error: { code: 'already-closed', detail: { cause: 'closeSocket:fail native failure' } },
    });
    expect(local.socket.poll()).toEqual([
      expect.objectContaining({ kind: 'close', attachmentId: local.attachmentId }),
    ]);
    expect(local.socket.close()).toMatchObject({
      ok: false,
      error: { detail: { cause: 'closeSocket:fail native failure' } },
    });
  });

  it('retains open-socket native errors and delayed local close failures', async () => {
    const failed = await connected();
    failed.native.error({ errMsg: 'socket disconnected from network' });
    expect(failed.socket.poll()).toEqual([
      expect.objectContaining({ kind: 'close', attachmentId: failed.attachmentId }),
    ]);
    expect(failed.socket.send(new Uint8Array())).toMatchObject({
      ok: false,
      error: {
        code: 'connection-failed',
        detail: { cause: 'socket disconnected from network' },
      },
    });
    const local = await connected();
    expect(local.socket.close().ok).toBe(true);
    local.native.stop.mock.calls[0]?.[0].fail({ errMsg: 'closeSocket:fail delayed failure' });
    expect(local.socket.close()).toMatchObject({
      ok: false,
      error: {
        code: 'already-closed',
        detail: { cause: 'closeSocket:fail delayed failure' },
      },
    });
  });
});

it('carries ordered binary frames over a real local socket and retires both attachments', async () => {
  const server = await startLocalWsServer();
  const sockets: WebSocket[] = [];
  const source: WechatSocketSource = {
    connectSocket(options) {
      // Only the native-call shape is supplied here. Payloads cross a real TCP socket.
      const socket = new WebSocket(options.url);
      sockets.push(socket);
      socket.binaryType = 'arraybuffer';
      return {
        onOpen: (callback) => socket.addEventListener('open', callback),
        onMessage: (callback) =>
          socket.addEventListener('message', (event) =>
            callback({ data: event.data as ArrayBuffer }),
          ),
        onError: (callback) => socket.addEventListener('error', callback),
        onClose: (callback) =>
          socket.addEventListener('close', (event) =>
            callback({ code: event.code, reason: event.reason }),
          ),
        send({ data, success, fail }) {
          try {
            socket.send(data);
            success();
          } catch (cause) {
            fail(cause);
          }
        },
        close({ code, fail }) {
          try {
            socket.close(code);
          } catch (cause) {
            fail(cause);
          }
        },
      };
    },
  };
  const connector = createWechatSocketConnector(source, server.url);
  const clients: WechatSocket[] = [];
  try {
    let previousAttachmentId: number | undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      const client = (await connector.connect(new AbortController().signal)).unwrap();
      clients.push(client);
      const local = await socketEventOf(client, 'open');
      const remote = await serverEventOf(server, 'open');
      expect(local.attachmentId).not.toBe(previousAttachmentId);
      previousAttachmentId = local.attachmentId;
      for (const value of [0, 127, 255]) {
        expect(client.send(Uint8Array.of(9, value, attempt, 9).subarray(1, 3)).ok).toBe(true);
        const received = await serverEventOf(server, 'message');
        expect(received).toMatchObject({ kind: 'message', data: Uint8Array.of(value, attempt) });
        remote.client.sendBinary(Uint8Array.of(value, attempt));
        expect(await socketEventOf(client, 'message')).toMatchObject({
          kind: 'message',
          data: Uint8Array.of(value, attempt),
        });
      }
      client.close();
      await serverEventOf(server, 'close');
    }
    await expect
      .poll(() => sockets.every((socket) => socket.readyState === WebSocket.CLOSED))
      .toBe(true);
  } finally {
    for (const client of clients) client.close();
    for (const socket of sockets) socket.close();
    await server.close();
  }
});

async function socketEventOf<K extends WechatSocketEvent['kind']>(
  socket: WechatSocket,
  kind: K,
): Promise<Extract<WechatSocketEvent, { readonly kind: K }>> {
  let found: Extract<WechatSocketEvent, { readonly kind: K }> | undefined;
  await expect
    .poll(() => {
      found ??= socket
        .poll()
        .find(
          (event): event is Extract<WechatSocketEvent, { readonly kind: K }> => event.kind === kind,
        );
      return found;
    })
    .toBeDefined();
  if (!found) throw new Error(`Missing socket event ${kind}`);
  return found;
}

async function serverEventOf<K extends LocalWsEvent['kind']>(
  server: LocalWsServer,
  kind: K,
): Promise<Extract<LocalWsEvent, { readonly kind: K }>> {
  let found: Extract<LocalWsEvent, { readonly kind: K }> | undefined;
  await expect
    .poll(() => {
      found ??= server
        .poll()
        .find((event): event is Extract<LocalWsEvent, { readonly kind: K }> => event.kind === kind);
      return found;
    })
    .toBeDefined();
  if (!found) throw new Error(`Missing server event ${kind}`);
  return found;
}
