const HEX_BYTE = Array.from({ length: 256 }, (_, value) => value.toString(16).padStart(2, '0'));

function hexByte(bytes: Uint8Array, index: number): string {
  return HEX_BYTE[bytes[index] ?? 0] ?? '00';
}

function formatUuidV4(bytes: Uint8Array): string {
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  return (
    `${hexByte(bytes, 0)}${hexByte(bytes, 1)}${hexByte(bytes, 2)}${hexByte(bytes, 3)}-` +
    `${hexByte(bytes, 4)}${hexByte(bytes, 5)}-` +
    `${hexByte(bytes, 6)}${hexByte(bytes, 7)}-` +
    `${hexByte(bytes, 8)}${hexByte(bytes, 9)}-` +
    `${hexByte(bytes, 10)}${hexByte(bytes, 11)}${hexByte(bytes, 12)}` +
    `${hexByte(bytes, 13)}${hexByte(bytes, 14)}${hexByte(bytes, 15)}`
  );
}

/**
 * Generates an RFC 4122 v4 UUID string across Secure Contexts, non-secure HTTP
 * browser/Worker contexts (where `crypto.randomUUID` is absent while
 * `crypto.getRandomValues` remains available), and hosts without Web Crypto.
 */
export function createRandomUuid(): string {
  const c = globalThis.crypto;
  if (typeof c?.randomUUID === 'function') return c.randomUUID();
  const bytes = new Uint8Array(16);
  if (typeof c?.getRandomValues === 'function') {
    c.getRandomValues(bytes);
  } else {
    for (let index = 0; index < 16; index += 1) {
      bytes[index] = Math.floor(Math.random() * 256);
    }
  }
  return formatUuidV4(bytes);
}
