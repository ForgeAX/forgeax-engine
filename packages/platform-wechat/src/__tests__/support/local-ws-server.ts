/// <reference types="node" />
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { Duplex } from 'node:stream';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export interface LocalWsClient {
  readonly id: number;
  sendBinary(payload: Uint8Array): void;
  close(): void;
}

export type LocalWsEvent =
  | { readonly kind: 'open'; readonly client: LocalWsClient }
  | { readonly kind: 'message'; readonly client: LocalWsClient; readonly data: Uint8Array }
  | { readonly kind: 'close'; readonly client: LocalWsClient };

export interface LocalWsServer {
  readonly port: number;
  readonly url: string;
  poll(): LocalWsEvent[];
  close(): Promise<void>;
}

function encodeServerFrame(opcode: number, payload: Uint8Array): Buffer {
  const len = payload.byteLength;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function decodeClientFrames(buffer: Buffer): {
  readonly frames: { readonly opcode: number; readonly payload: Uint8Array }[];
  readonly rest: Buffer;
} {
  const frames: { readonly opcode: number; readonly payload: Uint8Array }[] = [];
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    const b0 = buffer[offset] ?? 0;
    const b1 = buffer[offset + 1] ?? 0;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let payloadLen = b1 & 0x7f;
    let cursor = offset + 2;
    if (payloadLen === 126) {
      if (cursor + 2 > buffer.length) break;
      payloadLen = buffer.readUInt16BE(cursor);
      cursor += 2;
    } else if (payloadLen === 127) {
      if (cursor + 8 > buffer.length) break;
      payloadLen = Number(buffer.readBigUInt64BE(cursor));
      cursor += 8;
    }
    const maskLen = masked ? 4 : 0;
    if (cursor + maskLen + payloadLen > buffer.length) break;
    const mask = masked ? buffer.subarray(cursor, cursor + 4) : undefined;
    cursor += maskLen;
    const out = new Uint8Array(payloadLen);
    for (let i = 0; i < payloadLen; i++) {
      const byte = buffer[cursor + i] ?? 0;
      out[i] = mask ? byte ^ (mask[i & 3] ?? 0) : byte;
    }
    frames.push({ opcode, payload: out });
    offset = cursor + payloadLen;
  }
  return { frames, rest: buffer.subarray(offset) };
}

/** Minimal RFC 6455 binary WebSocket test server using only Node built-ins. */
export async function startLocalWsServer(): Promise<LocalWsServer> {
  const events: LocalWsEvent[] = [];
  const sockets = new Set<Duplex>();
  let nextId = 1;
  const server: Server = createServer();
  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    if (typeof key !== 'string') {
      socket.destroy();
      return;
    }
    const accept = createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    sockets.add(socket);
    let closed = false;
    let pending: Buffer = Buffer.alloc(0);
    const client: LocalWsClient = {
      id: nextId++,
      sendBinary(payload) {
        if (!closed && !socket.destroyed) socket.write(encodeServerFrame(0x2, payload));
      },
      close() {
        if (closed) return;
        closed = true;
        if (!socket.destroyed) {
          try {
            socket.write(encodeServerFrame(0x8, new Uint8Array(0)));
          } catch {
            // Socket already closing.
          }
          socket.end();
        }
      },
    };
    events.push({ kind: 'open', client });
    const markClosed = () => {
      if (closed) return;
      closed = true;
      sockets.delete(socket);
      events.push({ kind: 'close', client });
    };
    socket.on('data', (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      const parsed = decodeClientFrames(pending);
      pending = parsed.rest;
      for (const frame of parsed.frames) {
        if (frame.opcode === 0x8) {
          if (!socket.destroyed) {
            try {
              socket.write(encodeServerFrame(0x8, frame.payload));
            } catch {
              // Ignore half-closed write.
            }
            socket.end();
          }
          markClosed();
        } else if (frame.opcode === 0x9) {
          if (!socket.destroyed) socket.write(encodeServerFrame(0xa, frame.payload));
        } else if (frame.opcode === 0x2) {
          events.push({ kind: 'message', client, data: frame.payload });
        }
      }
    });
    socket.on('close', markClosed);
    socket.on('error', markClosed);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing local WebSocket port');
  return {
    port: address.port,
    url: `ws://127.0.0.1:${address.port}`,
    poll: () => events.splice(0),
    close: async () => {
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
