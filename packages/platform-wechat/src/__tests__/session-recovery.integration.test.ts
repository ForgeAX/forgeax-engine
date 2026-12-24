/// <reference types="node" />
import { expect, it } from 'vitest';
import {
  createWechatSocketConnector,
  type WechatSocket,
  type WechatSocketCloseEvent,
  type WechatSocketSource,
  type WechatSocketTask,
} from '../network.js';
import { type LocalWsClient, startLocalWsServer } from './support/local-ws-server.js';

function nativeSocket(url: string) {
  const socket = new WebSocket(url);
  socket.binaryType = 'arraybuffer';
  const received: Uint8Array[] = [];
  const callbacks = {
    open: () => {},
    message: (_event: { readonly data: string | ArrayBuffer }) => {},
    error: (_cause: unknown) => {},
    close: (_event: { readonly code: number; readonly reason: string }) => {},
  };
  const task: WechatSocketTask = {
    onOpen(callback) {
      callbacks.open = callback;
      socket.addEventListener('open', callback);
    },
    onMessage(callback) {
      callbacks.message = callback;
      socket.addEventListener('message', (event) => {
        const data = event.data as ArrayBuffer;
        received.push(new Uint8Array(data).slice());
        callback({ data });
      });
    },
    onError(callback) {
      callbacks.error = callback;
      socket.addEventListener('error', callback);
    },
    onClose(callback) {
      callbacks.close = callback;
      socket.addEventListener('close', (event) =>
        callback({ code: event.code, reason: event.reason }),
      );
    },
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
  return { socket, received, callbacks, task };
}

/** Minimal game-level frame: [kind (1=baseline,2=delta), sessionId, epoch, seq, value]. */
function encodeFrame(kind: 1 | 2, sessionId: number, epoch: number, seq: number, value: number) {
  return Uint8Array.of(kind, sessionId, epoch, seq, value);
}

it('recovers real WeChat socket attachments via onClose reconnect callback and fences retired SocketTask callbacks', async () => {
  const server = await startLocalWsServer();
  const attachments: ReturnType<typeof nativeSocket>[] = [];
  const closeNotifications: WechatSocketCloseEvent[] = [];
  const source: WechatSocketSource = {
    connectSocket({ url }) {
      // Supplies only the SocketTask shape; every frame crosses real TCP.
      const attachment = nativeSocket(url);
      attachments.push(attachment);
      return attachment.task;
    },
  };
  const connector = createWechatSocketConnector(source, server.url, {
    maxQueuedEvents: 16,
    maxQueuedBytes: 1024,
    maxBufferedBytes: 1024,
    onClose: (event) => closeNotifications.push(event),
  });

  const sessionId = 42;
  let currentEpoch = 1;
  let lastSeq = 0;
  let stateValue: number | undefined;
  let activeSocket: WechatSocket | undefined;
  const openedSockets: WechatSocket[] = [];
  const serverClients: LocalWsClient[] = [];

  const pollServer = () => {
    for (const event of server.poll()) {
      if (event.kind === 'open') serverClients.push(event.client);
    }
  };

  const applyClientFrames = (socket: WechatSocket) => {
    let staleIgnored = 0;
    for (const event of socket.poll()) {
      if (event.kind !== 'message' || event.data.byteLength !== 5) continue;
      const [kind, sid, epoch, seq, value] = event.data;
      if (sid !== sessionId || epoch === undefined || seq === undefined || value === undefined)
        continue;
      if (epoch < currentEpoch) {
        staleIgnored += 1;
        continue;
      }
      if (epoch > currentEpoch) {
        if (kind !== 1 || seq !== 1) continue;
        currentEpoch = epoch;
        lastSeq = 1;
        stateValue = value;
        continue;
      }
      if (seq <= lastSeq) continue;
      lastSeq = seq;
      stateValue = value;
    }
    return staleIgnored;
  };

  try {
    // Initial attachment and ordered baseline + delta exchange.
    const firstSocket = (await connector.connect(new AbortController().signal)).unwrap();
    activeSocket = firstSocket;
    openedSockets.push(firstSocket);
    await expect
      .poll(() => {
        pollServer();
        return serverClients.length;
      })
      .toBe(1);
    const firstServerClient = serverClients[0];
    if (!firstServerClient) throw new Error('Missing first server client');
    const baseline = encodeFrame(1, sessionId, 1, 1, 7);
    const delta = encodeFrame(2, sessionId, 1, 2, 11);
    firstServerClient.sendBinary(baseline);
    await expect
      .poll(() => {
        applyClientFrames(firstSocket);
        return stateValue;
      })
      .toBe(7);

    firstServerClient.sendBinary(delta);
    await expect
      .poll(() => {
        applyClientFrames(firstSocket);
        return stateValue;
      })
      .toBe(11);
    expect(firstSocket.bufferedBytes).toBe(0);
    expect(firstSocket.pendingSends).toBe(0);

    // Interrupt the real TCP transport and verify onClose triggers replacement reconnect.
    const firstNative = attachments[0];
    if (!firstNative) throw new Error('Missing first native attachment');
    firstNative.socket.close(1000, 'transport interrupted');
    await expect.poll(() => closeNotifications.length).toBe(1);
    expect(closeNotifications[0]).toMatchObject({
      attachmentId: firstSocket.attachmentId,
      code: 1000,
    });
    expect(firstSocket.state).toBe('closed');
    expect(firstSocket.send(Uint8Array.of(1))).toMatchObject({
      ok: false,
      error: { code: 'connection-closed' },
    });

    // Open replacement attachment on the same connector.
    const replacementSocket = (await connector.connect(new AbortController().signal)).unwrap();
    activeSocket = replacementSocket;
    openedSockets.push(replacementSocket);
    expect(replacementSocket.attachmentId).not.toBe(firstSocket.attachmentId);
    expect(attachments).toHaveLength(2);
    const replacementNative = attachments[1];
    if (!replacementNative) throw new Error('Missing replacement native attachment');
    expect(replacementNative.socket.readyState).toBe(WebSocket.OPEN);

    await expect
      .poll(() => {
        pollServer();
        return serverClients.length;
      })
      .toBe(2);
    const replacementServerClient = serverClients[1];
    if (!replacementServerClient) throw new Error('Missing replacement server client');

    // Inject late callbacks on the retired first SocketTask: every callback must be fenced.
    firstNative.callbacks.message({ data: new Uint8Array(baseline).buffer });
    firstNative.callbacks.open();
    firstNative.callbacks.error(new Error('late retired SocketTask error'));
    firstNative.callbacks.close({ code: 1006, reason: 'late retired SocketTask close' });
    expect(firstSocket.poll().filter((event) => event.kind === 'message')).toEqual([]);
    expect(closeNotifications).toHaveLength(1);
    expect(replacementNative.received).toEqual([]);

    // Fresh baseline on new epoch arrives and advances state cleanly.
    const resumedBaseline = encodeFrame(1, sessionId, 2, 1, 23);
    replacementServerClient.sendBinary(resumedBaseline);
    await expect
      .poll(() => {
        applyClientFrames(replacementSocket);
        return stateValue;
      })
      .toBe(23);
    expect(currentEpoch).toBe(2);
    expect(lastSeq).toBe(1);

    // A stale epoch frame sent over the replacement socket is ignored without rolling back state.
    replacementServerClient.sendBinary(delta);
    let ignored = 0;
    await expect
      .poll(() => {
        ignored += applyClientFrames(replacementSocket);
        return ignored;
      })
      .toBe(1);
    expect(stateValue).toBe(23);

    // Subsequent new-epoch delta converges normally and outbound buffer stays bounded.
    replacementServerClient.sendBinary(encodeFrame(2, sessionId, 2, 2, 29));
    await expect
      .poll(() => {
        applyClientFrames(replacementSocket);
        return stateValue;
      })
      .toBe(29);
    expect(replacementSocket.send(new Uint8Array(2048))).toMatchObject({
      ok: false,
      error: { code: 'send-failed' },
    });
    expect(replacementSocket.send(Uint8Array.of(9, 8)).ok).toBe(true);

    // Clean close retires all real TCP attachments.
    expect(replacementSocket.close().ok).toBe(true);
    expect(closeNotifications).toHaveLength(2);
    await expect
      .poll(() => attachments.every(({ socket }) => socket.readyState === WebSocket.CLOSED))
      .toBe(true);
    expect(activeSocket.state).toBe('closed');
  } finally {
    for (const socket of openedSockets) socket.close();
    for (const { socket } of attachments) socket.close();
    await server.close();
  }
});
