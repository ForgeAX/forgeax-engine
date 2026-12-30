import { ok, type Result } from '@forgeax/engine-types';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { gzip, ungzip } from '#tape-gzip';
import { type createRhiDebugError, debugFailure, invalidTape } from '../errors';
import { digestBytesAsync } from './digest-async';
import {
  type RhiCallEvent,
  TAPE_MAGIC,
  type Tape,
  type TapeBlobCompression,
  type TapeEncodeOptions,
} from './types';
import { validateTape } from './validation';

const MAGIC_BYTES = new TextEncoder().encode(TAPE_MAGIC);
/** Fixed container preamble: magic, index length, payload length. */
export const TAPE_PREAMBLE_BYTES = MAGIC_BYTES.byteLength + 8;

type TapeInvalid = ReturnType<typeof createRhiDebugError<'tape-invalid'>>;

/** One blob-table row: where a payload lives in the container and its SHA-256. */
export interface TapeBlobEntry {
  readonly hash: string;
  readonly offset: number;
  readonly length: number;
  readonly compression: TapeBlobCompression;
  readonly digest: string;
}

/** The validated container index; blob payloads are located, not resident. */
export interface TapeContainerIndex {
  readonly header: Tape['header'];
  readonly bootstrap: Tape['bootstrap'];
  readonly events: readonly RhiCallEvent[];
  readonly blobs: readonly TapeBlobEntry[];
  /** Absolute container offset of the first payload byte. */
  readonly payloadStart: number;
  /** Exact container length the preamble declares. */
  readonly byteLength: number;
}

/** A container as ordered zero-copy parts: preamble+index, then blob payloads. */
export interface EncodedTapeParts {
  readonly parts: readonly Uint8Array[];
  readonly byteLength: number;
}

/** @internal Recorder blob hashes are SHA-256 of the raw bytes, so uncompressed digests are known. */
export interface EncodePartsOptions extends TapeEncodeOptions {
  readonly contentHashes?: boolean;
}

export function encodeTapeParts(
  tape: Tape,
  options: EncodePartsOptions = {},
): Result<EncodedTapeParts, TapeInvalid> {
  const validation = validateTape(tape);
  if (!validation.ok) return validation;
  const payloads: Uint8Array[] = [];
  const blobs: TapeBlobEntry[] = [];
  let offset = 0;
  for (const blob of tape.blobs) {
    // Parts borrow the blob bytes; callers that need ownership materialize once.
    const raw = blob.bytes;
    const requested = options.compression ?? blob.compression;
    const compressed = requested === 'none' ? raw : gzip(raw);
    const worthwhile =
      compressed.byteLength + Math.max(32, Math.ceil(raw.byteLength / 100)) < raw.byteLength;
    const compression = requested === 'auto' ? (worthwhile ? 'gzip' : 'none') : requested;
    const payload = compression === 'gzip' ? compressed : raw;
    payloads.push(payload);
    const known = options.contentHashes === true && compression === 'none';
    blobs.push({
      hash: blob.hash,
      offset,
      length: payload.byteLength,
      compression,
      digest: known ? blob.hash : digestBytes(payload),
    });
    offset += payload.byteLength;
  }
  const json = canonicalJson({
    header: { ...tape.header, blobCount: blobs.length },
    bootstrap: tape.bootstrap,
    events: tape.events,
    blobs,
  });
  const jsonBytes = new TextEncoder().encode(json);
  const head = new Uint8Array(TAPE_PREAMBLE_BYTES + jsonBytes.byteLength);
  head.set(MAGIC_BYTES, 0);
  const view = new DataView(head.buffer);
  view.setUint32(MAGIC_BYTES.byteLength, jsonBytes.byteLength, true);
  view.setUint32(MAGIC_BYTES.byteLength + 4, offset, true);
  head.set(jsonBytes, TAPE_PREAMBLE_BYTES);
  return ok({ parts: [head, ...payloads], byteLength: head.byteLength + offset });
}

const ASYNC_GZIP_MIN_BYTES = 4096;
const ASYNC_ENCODE_CONCURRENCY = 8;
const ASYNC_DECODE_CONCURRENCY = 8;

async function ungzipAsync(bytes: Uint8Array): Promise<Uint8Array> {
  if (bytes.byteLength < ASYNC_GZIP_MIN_BYTES || typeof DecompressionStream !== 'function') {
    return new Uint8Array(ungzip(bytes));
  }
  try {
    const stream = new DecompressionStream('gzip');
    const writer = stream.writable.getWriter();
    const view =
      bytes.buffer instanceof ArrayBuffer
        ? (bytes as Uint8Array<ArrayBuffer>)
        : new Uint8Array(bytes);
    const writePromise = writer.write(view).then(() => writer.close());
    const reader = stream.readable.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value !== undefined && value.byteLength > 0) {
        chunks.push(value);
        total += value.byteLength;
      }
    }
    await writePromise;
    return concatParts(chunks, total);
  } catch {
    return new Uint8Array(ungzip(bytes));
  }
}

async function verifyBlobDigestAsync(bytes: Uint8Array): Promise<string> {
  if (bytes.buffer instanceof ArrayBuffer) {
    return digestBytesAsync(bytes as Uint8Array<ArrayBuffer>);
  }
  return digestBytes(bytes);
}

async function decodeSingleBlobAsync(
  payload: Uint8Array,
  blob: TapeBlobEntry,
): Promise<Result<Tape['blobs'][number], TapeInvalid>> {
  const stored = payload.subarray(blob.offset, blob.offset + blob.length);
  const digestPromise = verifyBlobDigestAsync(stored);
  const decompressPromise =
    blob.compression === 'gzip'
      ? ungzipAsync(stored).then(
          (raw) => ({ ok: true as const, raw }),
          () => ({ ok: false as const }),
        )
      : Promise.resolve({ ok: true as const, raw: stored });
  const [digest, decompressed] = await Promise.all([digestPromise, decompressPromise]);
  if (digest !== blob.digest) return invalidTape(`blob digest mismatch for ${blob.hash}`);
  if (!decompressed.ok) {
    return debugFailure('tape-invalid', {
      stage: 'decode',
      cause: `blob decompression failed for ${blob.hash}`,
    });
  }
  return ok({ hash: blob.hash, bytes: decompressed.raw, compression: blob.compression });
}

async function gzipAsync(bytes: Uint8Array): Promise<Uint8Array> {
  if (bytes.byteLength < ASYNC_GZIP_MIN_BYTES || typeof CompressionStream !== 'function') {
    return gzip(bytes);
  }
  try {
    const stream = new CompressionStream('gzip');
    const writer = stream.writable.getWriter();
    const view =
      bytes.buffer instanceof ArrayBuffer
        ? (bytes as Uint8Array<ArrayBuffer>)
        : new Uint8Array(bytes);
    const writePromise = writer.write(view).then(() => writer.close());
    const reader = stream.readable.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value !== undefined && value.byteLength > 0) {
        chunks.push(value);
        total += value.byteLength;
      }
    }
    await writePromise;
    return concatParts(chunks, total);
  } catch {
    return gzip(bytes);
  }
}

/**
 * Async container encoder that uses native `CompressionStream('gzip')` and
 * WebCrypto SHA-256 across bounded concurrent workers so large GPU resource
 * snapshots do not block the Render Worker thread in pure-JS deflate/hashing.
 */
export async function encodeTapePartsAsync(
  tape: Tape,
  options: EncodePartsOptions = {},
): Promise<Result<EncodedTapeParts, TapeInvalid>> {
  const validation = validateTape(tape);
  if (!validation.ok) return validation;
  const count = tape.blobs.length;
  const processed = new Array<{
    readonly hash: string;
    readonly payload: Uint8Array;
    readonly compression: TapeBlobCompression;
    readonly digest: string;
  }>(count);

  let nextIndex = 0;
  const workerCount = Math.min(ASYNC_ENCODE_CONCURRENCY, Math.max(1, count));
  const runWorker = async () => {
    for (;;) {
      const index = nextIndex++;
      if (index >= count) return;
      const blob = tape.blobs[index];
      if (blob === undefined) return;
      const raw = blob.bytes;
      const requested = options.compression ?? blob.compression;
      const compressed = requested === 'none' ? raw : await gzipAsync(raw);
      const worthwhile =
        compressed.byteLength + Math.max(32, Math.ceil(raw.byteLength / 100)) < raw.byteLength;
      const compression: TapeBlobCompression =
        requested === 'auto' ? (worthwhile ? 'gzip' : 'none') : requested;
      const payload = compression === 'gzip' ? compressed : raw;
      const known = options.contentHashes === true && compression === 'none';
      let digest: string;
      if (known) {
        digest = blob.hash;
      } else if (payload.buffer instanceof ArrayBuffer) {
        digest = await digestBytesAsync(payload as Uint8Array<ArrayBuffer>);
      } else {
        digest = digestBytes(payload);
      }
      processed[index] = { hash: blob.hash, payload, compression, digest };
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

  const payloads: Uint8Array[] = [];
  const blobs: TapeBlobEntry[] = [];
  let offset = 0;
  for (const item of processed) {
    payloads.push(item.payload);
    blobs.push({
      hash: item.hash,
      offset,
      length: item.payload.byteLength,
      compression: item.compression,
      digest: item.digest,
    });
    offset += item.payload.byteLength;
  }
  const json = canonicalJson({
    header: { ...tape.header, blobCount: blobs.length },
    bootstrap: tape.bootstrap,
    events: tape.events,
    blobs,
  });
  const jsonBytes = new TextEncoder().encode(json);
  const head = new Uint8Array(TAPE_PREAMBLE_BYTES + jsonBytes.byteLength);
  head.set(MAGIC_BYTES, 0);
  const view = new DataView(head.buffer);
  view.setUint32(MAGIC_BYTES.byteLength, jsonBytes.byteLength, true);
  view.setUint32(MAGIC_BYTES.byteLength + 4, offset, true);
  head.set(jsonBytes, TAPE_PREAMBLE_BYTES);
  return ok({ parts: [head, ...payloads], byteLength: head.byteLength + offset });
}

export function encodeTape(
  tape: Tape,
  options: TapeEncodeOptions = {},
): Result<Uint8Array, TapeInvalid> {
  const encoded = encodeTapeParts(tape, options);
  if (!encoded.ok) return encoded;
  return ok(concatParts(encoded.value.parts, encoded.value.byteLength));
}

export function concatParts(parts: readonly Uint8Array[], byteLength: number): Uint8Array {
  const output = new Uint8Array(byteLength);
  let cursor = 0;
  for (const part of parts) {
    output.set(part, cursor);
    cursor += part.byteLength;
  }
  return output;
}

/** Fixed-size container windows; a window inside one part is a view, a spanning one a copy. */
export function* sliceParts(
  parts: readonly Uint8Array[],
  chunkBytes: number,
): Generator<{ readonly offset: number; readonly bytes: Uint8Array }> {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  let partIndex = 0;
  let partOffset = 0;
  for (let offset = 0; offset < total; offset += chunkBytes) {
    const length = Math.min(chunkBytes, total - offset);
    let part = parts[partIndex] ?? new Uint8Array();
    while (partOffset === part.byteLength && partIndex < parts.length - 1) {
      partIndex += 1;
      partOffset = 0;
      part = parts[partIndex] ?? new Uint8Array();
    }
    if (part.byteLength - partOffset >= length) {
      yield { offset, bytes: part.subarray(partOffset, partOffset + length) };
      partOffset += length;
      continue;
    }
    const bytes = new Uint8Array(length);
    let filled = 0;
    while (filled < length) {
      part = parts[partIndex] ?? new Uint8Array();
      const take = Math.min(length - filled, part.byteLength - partOffset);
      bytes.set(part.subarray(partOffset, partOffset + take), filled);
      filled += take;
      partOffset += take;
      if (partOffset === part.byteLength && partIndex < parts.length - 1) {
        partIndex += 1;
        partOffset = 0;
      }
    }
    yield { offset, bytes };
  }
}

/** Reads the preamble and returns where the index ends and how long the container is. */
export function readTapePreamble(
  preamble: Uint8Array,
): Result<{ readonly indexEnd: number; readonly byteLength: number }, TapeInvalid> {
  if (preamble.byteLength < TAPE_PREAMBLE_BYTES)
    return debugFailure('tape-invalid', { stage: 'decode', cause: 'container is truncated' });
  for (let i = 0; i < MAGIC_BYTES.byteLength; i++) {
    if (preamble[i] !== MAGIC_BYTES[i])
      return debugFailure('tape-invalid', {
        stage: 'decode',
        cause: 'magic does not match RHITAPE',
      });
  }
  const view = new DataView(preamble.buffer, preamble.byteOffset, TAPE_PREAMBLE_BYTES);
  const indexEnd = TAPE_PREAMBLE_BYTES + view.getUint32(MAGIC_BYTES.byteLength, true);
  const payloadLength = view.getUint32(MAGIC_BYTES.byteLength + 4, true);
  return ok({ indexEnd, byteLength: indexEnd + payloadLength });
}

/**
 * Decodes and structurally validates the container index without touching blob
 * payloads. `prefix` must hold at least the preamble and canonical JSON.
 */
export function decodeTapeContainerIndex(
  prefix: Uint8Array,
  byteLength: number,
): Result<TapeContainerIndex, TapeInvalid> {
  const preamble = readTapePreamble(prefix);
  if (!preamble.ok) return preamble;
  const { indexEnd } = preamble.value;
  if (indexEnd > prefix.byteLength || preamble.value.byteLength !== byteLength)
    return debugFailure('tape-invalid', {
      stage: 'decode',
      cause: 'container length is out of bounds',
    });
  let wire: Omit<TapeContainerIndex, 'payloadStart' | 'byteLength'>;
  try {
    wire = JSON.parse(new TextDecoder().decode(prefix.subarray(TAPE_PREAMBLE_BYTES, indexEnd)));
  } catch {
    return debugFailure('tape-invalid', { stage: 'decode', cause: 'canonical JSON is invalid' });
  }
  if (
    wire?.header == null ||
    typeof wire.header !== 'object' ||
    !Array.isArray(wire.events) ||
    !Array.isArray(wire.blobs)
  )
    return invalidTape('required tape fields are missing');
  const payloadLength = byteLength - indexEnd;
  for (const blob of wire.blobs) {
    if (
      typeof blob?.hash !== 'string' ||
      typeof blob.digest !== 'string' ||
      (blob.compression !== 'none' && blob.compression !== 'gzip') ||
      !Number.isInteger(blob.offset) ||
      !Number.isInteger(blob.length) ||
      blob.offset < 0 ||
      blob.length < 0 ||
      blob.offset + blob.length > payloadLength
    )
      return invalidTape('blob table entry is out of bounds');
  }
  const index: TapeContainerIndex = {
    header: wire.header,
    bootstrap: wire.bootstrap ?? [],
    events: wire.events,
    blobs: wire.blobs,
    payloadStart: indexEnd,
    byteLength,
  };
  return validateTape(index);
}

export function decodeTape(bytes: Uint8Array): Result<Tape, TapeInvalid> {
  const decoded = decodeTapeContainerIndex(bytes, bytes.byteLength);
  if (!decoded.ok) return decoded;
  const index = decoded.value;
  const payload = bytes.subarray(index.payloadStart);
  const blobs = [];
  for (const blob of index.blobs) {
    // Borrow the container bytes: copying every blob doubled peak memory on
    // half-gigabyte tapes. Uncompressed blobs alias the caller's buffer.
    const stored = payload.subarray(blob.offset, blob.offset + blob.length);
    if (digestBytes(stored) !== blob.digest)
      return invalidTape(`blob digest mismatch for ${blob.hash}`);
    let raw: Uint8Array;
    try {
      raw = blob.compression === 'gzip' ? new Uint8Array(ungzip(stored)) : stored;
    } catch {
      return debugFailure('tape-invalid', {
        stage: 'decode',
        cause: `blob decompression failed for ${blob.hash}`,
      });
    }
    blobs.push({ hash: blob.hash, bytes: raw, compression: blob.compression });
  }
  return ok({ header: index.header, bootstrap: index.bootstrap, events: index.events, blobs });
}

/**
 * Async tape decoder that verifies SHA-256 digests via WebCrypto and inflates
 * gzip payloads via native `DecompressionStream('gzip')` with bounded
 * concurrency so large tapes avoid blocking the browser main thread in pure-JS
 * inflate/hashing loops.
 */
export async function decodeTapeAsync(bytes: Uint8Array): Promise<Result<Tape, TapeInvalid>> {
  const decoded = decodeTapeContainerIndex(bytes, bytes.byteLength);
  if (!decoded.ok) return decoded;
  const index = decoded.value;
  const payload = bytes.subarray(index.payloadStart);
  const count = index.blobs.length;
  const blobs = new Array<Tape['blobs'][number]>(count);
  let nextIndex = 0;
  let failure: Result<never, TapeInvalid> | undefined;
  const workerCount = Math.min(ASYNC_DECODE_CONCURRENCY, Math.max(1, count));
  const runWorker = async () => {
    for (;;) {
      if (failure !== undefined) return;
      const i = nextIndex++;
      if (i >= count) return;
      const entry = index.blobs[i];
      if (entry === undefined) return;
      const decodedBlob = await decodeSingleBlobAsync(payload, entry);
      if (!decodedBlob.ok) {
        failure ??= decodedBlob;
        return;
      }
      blobs[i] = decodedBlob.value;
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  if (failure !== undefined) return failure;
  return ok({ header: index.header, bootstrap: index.bootstrap, events: index.events, blobs });
}

function canonicalJson(value: unknown): string | undefined {
  if (value === null || typeof value !== 'object' || value instanceof Date)
    return JSON.stringify(value);
  if (Array.isArray(value)) {
    const items: string[] = [];
    for (const item of value) items.push(canonicalJson(item) ?? 'null');
    return `[${items.join(',')}]`;
  }
  const object = value as Record<string, unknown>;
  const fields: string[] = [];
  for (const key of Object.keys(object).sort()) {
    const field = canonicalJson(object[key]);
    if (field !== undefined) fields.push(`${JSON.stringify(key)}:${field}`);
  }
  return `{${fields.join(',')}}`;
}

interface NodeHash {
  update(bytes: Uint8Array): NodeHash;
  digest(encoding: 'hex'): string;
}

interface NodeCrypto {
  createHash(algorithm: 'sha256'): NodeHash;
}

// Node exposes a synchronous native SHA-256 (~20x the portable JS hash on
// half-gigabyte tapes); browsers keep the portable implementation.
const nodeCrypto: NodeCrypto | undefined = (
  globalThis as {
    readonly process?: { readonly getBuiltinModule?: (id: string) => unknown };
  }
).process?.getBuiltinModule?.('node:crypto') as NodeCrypto | undefined;

export function digestBytes(bytes: Uint8Array): string {
  return digestParts([bytes]);
}

/** SHA-256 of the concatenation of `parts`, without materializing it. */
export function digestParts(parts: readonly Uint8Array[]): string {
  if (nodeCrypto !== undefined) {
    const hash = nodeCrypto.createHash('sha256');
    for (const part of parts) hash.update(part);
    return `sha256:${hash.digest('hex')}`;
  }
  const hash = sha256.create();
  for (const part of parts) hash.update(part);
  return `sha256:${bytesToHex(hash.digest())}`;
}

export { digestBytesAsync } from './digest-async';
