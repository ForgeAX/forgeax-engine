const SNAKE_WIRE_MAGIC = 0x53;
const SNAKE_WIRE_VERSION = 1;

const KIND_NAMES = {
  1: 'session-open',
  2: 'session-resume',
  3: 'baseline',
  4: 'delta',
  5: 'ack',
  6: 'command',
};

/** Decode the binary multiplayer-snake packet header for Node chaos/e2e scripts. */
export function decodeSnakePacketHeader(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 11) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint8(0) !== SNAKE_WIRE_MAGIC || view.getUint8(1) !== SNAKE_WIRE_VERSION)
    return undefined;
  const kind = KIND_NAMES[view.getUint8(2)];
  if (kind === undefined) return undefined;
  const sessionId = view.getUint32(3);
  const epoch = view.getUint32(7);
  if (sessionId === 0) return undefined;
  if (kind === 'session-open' || kind === 'session-resume' || kind === 'command') {
    return { kind, sessionId, epoch };
  }
  if (bytes.byteLength < 15) return undefined;
  const sequence = view.getUint32(11);
  if (kind === 'ack') return { kind, sessionId, epoch, sequence };
  if (bytes.byteLength < 19) return undefined;
  const tick = view.getUint32(15);
  return { kind, sessionId, epoch, sequence, tick };
}
