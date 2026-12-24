import { sha256 as digest } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

interface NodeHash {
  update(input: string | Uint8Array): NodeHash;
  digest(encoding: 'hex'): string;
}

// Match the RHI Debug codec's optional native path without a Node-only import
// in browser/Worker bundles. Older Node carriers retain the portable digest.
// Resolve lazily so importing unrelated helpers from `@forgeax/engine-types`
// does not retain a module-evaluation side effect.
type NodeCryptoHashFactory = { createHash(algorithm: 'sha256'): NodeHash };
let resolvedNodeCrypto: NodeCryptoHashFactory | null | undefined;
function getNodeCrypto(): NodeCryptoHashFactory | undefined {
  if (resolvedNodeCrypto === undefined) {
    resolvedNodeCrypto =
      ((
        globalThis as {
          readonly process?: { readonly getBuiltinModule?: (id: string) => unknown };
        }
      ).process?.getBuiltinModule?.('node:crypto') as NodeCryptoHashFactory | undefined) ?? null;
  }
  return resolvedNodeCrypto ?? undefined;
}

/**
 * Deterministic synchronous SHA-256 hex for runtime contract identities. Text
 * hashes its UTF-8 encoding, so `sha256(text)` equals `sha256(utf8Bytes(text))`.
 */
export function sha256(input: string | Uint8Array | Iterable<string | Uint8Array>): string {
  const nodeCrypto = getNodeCrypto();
  if (typeof input === 'string' || ArrayBuffer.isView(input)) {
    if (nodeCrypto !== undefined)
      return nodeCrypto.createHash('sha256').update(input).digest('hex');
    return bytesToHex(digest(typeof input === 'string' ? new TextEncoder().encode(input) : input));
  }
  // Canonical publication producers stream chunks rather than joining a body
  // that may exceed the JavaScript string limit. Original byte identities stay intact.
  if (nodeCrypto !== undefined) {
    const hash = nodeCrypto.createHash('sha256');
    for (const chunk of input) hash.update(chunk);
    return hash.digest('hex');
  }
  const hash = digest.create();
  const encoder = new TextEncoder();
  for (const chunk of input) hash.update(typeof chunk === 'string' ? encoder.encode(chunk) : chunk);
  return bytesToHex(hash.digest());
}

/** Deterministic synchronous SHA-256 for raw runtime readback bytes. */
export function sha256Bytes(input: Uint8Array): string {
  const nodeCrypto = getNodeCrypto();
  if (nodeCrypto !== undefined) return nodeCrypto.createHash('sha256').update(input).digest('hex');
  return bytesToHex(digest(input));
}

/** Compute a hex digest with Web Crypto. Web Crypto snapshots ordinary byte views on submission. */
export async function sha256Async(input: Uint8Array): Promise<string> {
  const bytes =
    input.buffer instanceof ArrayBuffer
      ? (input as Uint8Array<ArrayBuffer>)
      : new Uint8Array(input);
  return bytesToHex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
}
