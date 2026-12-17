// Bounded-memory validation of an on-disk .rhitape or FXKJ kernel journal:
// - .rhitape: the index is decoded from the file prefix, then one sequential
//   pass hashes every blob payload and the whole container.
// - FXKJ kernel journal: the binary header and call records are structurally
//   verified up to exact EOF and the whole file is hashed with SHA-256.

import { createHash, type Hash } from 'node:crypto';
import { type FileHandle, open } from 'node:fs/promises';
import {
  decodeTapeContainerIndex,
  readTapePreamble,
  TAPE_PREAMBLE_BYTES,
  type TapeBlobEntry,
} from '../protocol/codec';

const READ_WINDOW = 16 * 1024 * 1024;
const FXKJ_MAGIC = 0x4a4b5846;
const FXKJ_VERSION = 1;
const MAX_JOURNAL_BYTES = 256 * 1024 * 1024;
const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true });

export type TapeFileResult =
  | { readonly ok: true; readonly digest: string; readonly bytes: number }
  | { readonly ok: false; readonly hint: string };

interface JournalCursor {
  readonly bytes: Uint8Array;
  readonly view: DataView;
  at: number;
}

function takeJournalSpan(cursor: JournalCursor, count: number): number | null {
  if (count < 0 || cursor.at + count > cursor.bytes.byteLength) return null;
  const start = cursor.at;
  cursor.at += count;
  return start;
}

function readJournalU8(cursor: JournalCursor): number | null {
  const start = takeJournalSpan(cursor, 1);
  return start === null ? null : cursor.view.getUint8(start);
}

function readJournalU32(cursor: JournalCursor): number | null {
  const start = takeJournalSpan(cursor, 4);
  return start === null ? null : cursor.view.getUint32(start, true);
}

function skipJournalBlob(cursor: JournalCursor): number | null {
  const len = readJournalU32(cursor);
  if (len === null || takeJournalSpan(cursor, len) === null) return null;
  return len;
}

function skipJournalText(cursor: JournalCursor, requireNonEmpty = false): boolean {
  const len = readJournalU32(cursor);
  if (len === null || (requireNonEmpty && len === 0)) return false;
  const start = takeJournalSpan(cursor, len);
  if (start === null) return false;
  try {
    STRICT_UTF8.decode(cursor.bytes.subarray(start, start + len));
    return true;
  } catch {
    return false;
  }
}

function validateJournalArg(cursor: JournalCursor, tag: number): string | null {
  if (tag === 0 || tag === 2 || tag === 3) return null;
  if (tag === 1)
    return takeJournalSpan(cursor, 8) === null ? 'the kernel journal is truncated' : null;
  if (tag === 4)
    return skipJournalText(cursor) ? null : 'the kernel journal is truncated or invalid UTF-8';
  if (tag >= 5 && tag <= 7) {
    const len = skipJournalBlob(cursor);
    if (len === null) return 'the kernel journal is truncated';
    if ((tag === 6 || tag === 7) && len % 4 !== 0) {
      return 'the kernel journal typed-array byte length is misaligned';
    }
    return null;
  }
  if (tag === 8) {
    const entries = readJournalU32(cursor);
    if (entries === null) return 'the kernel journal is truncated';
    for (let i = 0; i < entries; i++) {
      if (!skipJournalText(cursor)) return 'the kernel journal is truncated or invalid UTF-8';
    }
    return null;
  }
  return `kernel journal has unknown value tag ${tag}`;
}

function validateJournalCall(cursor: JournalCursor): string | null {
  if (!skipJournalText(cursor, true)) return 'the kernel journal is truncated or missing call name';
  const argCount = readJournalU8(cursor);
  if (argCount === null) return 'the kernel journal is truncated';
  for (let i = 0; i < argCount; i++) {
    const tag = readJournalU8(cursor);
    if (tag === null) return 'the kernel journal is truncated';
    const argFailure = validateJournalArg(cursor, tag);
    if (argFailure !== null) return argFailure;
  }
  const stagedFlag = readJournalU8(cursor);
  if (stagedFlag === null) return 'the kernel journal is truncated';
  if (stagedFlag === 0) return null;
  if (stagedFlag === 1) {
    return skipJournalBlob(cursor) === null ? 'the kernel journal is truncated' : null;
  }
  return `kernel journal has invalid staged flag ${stagedFlag}`;
}

async function verifyKernelJournalFile(file: FileHandle, size: number): Promise<TapeFileResult> {
  if (size < 24) return { ok: false, hint: 'the kernel journal is truncated' };
  if (size > MAX_JOURNAL_BYTES) {
    return { ok: false, hint: 'the kernel journal exceeds the dev-server size ceiling' };
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  while (offset < size) {
    const { bytesRead } = await file.read(bytes, offset, size - offset, offset);
    if (bytesRead <= 0) return { ok: false, hint: 'container ended while reading' };
    offset += bytesRead;
  }
  const cursor: JournalCursor = {
    bytes,
    view: new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    at: 0,
  };
  if (readJournalU32(cursor) !== FXKJ_MAGIC) return { ok: false, hint: 'not a kernel journal' };
  const version = readJournalU32(cursor);
  if (version !== FXKJ_VERSION) {
    return { ok: false, hint: `kernel journal version ${String(version)} is not supported` };
  }
  if (
    readJournalU32(cursor) === null ||
    readJournalU32(cursor) === null ||
    !skipJournalText(cursor, true)
  ) {
    return { ok: false, hint: 'the kernel journal header is truncated or invalid' };
  }
  const callCount = readJournalU32(cursor);
  if (callCount === null) return { ok: false, hint: 'the kernel journal is truncated' };
  for (let i = 0; i < callCount; i++) {
    const callFailure = validateJournalCall(cursor);
    if (callFailure !== null) return { ok: false, hint: callFailure };
  }
  if (cursor.at !== size) {
    return { ok: false, hint: 'the kernel journal has trailing bytes past declared call count' };
  }
  const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
  return { ok: true, digest, bytes: size };
}

function hasFxkjMagicPrefix(preamble: Uint8Array): boolean {
  return (
    preamble.byteLength >= 4 &&
    new DataView(preamble.buffer, preamble.byteOffset, preamble.byteLength).getUint32(0, true) ===
      FXKJ_MAGIC
  );
}

export async function verifyTapeFile(path: string): Promise<TapeFileResult> {
  const file = await open(path, 'r');
  try {
    const { size } = await file.stat();
    const preamble = new Uint8Array(Math.min(size, TAPE_PREAMBLE_BYTES));
    await file.read(preamble, 0, preamble.byteLength, 0);
    if (hasFxkjMagicPrefix(preamble)) return await verifyKernelJournalFile(file, size);
    const declared = readTapePreamble(preamble);
    if (!declared.ok) return { ok: false, hint: declared.error.hint };
    if (declared.value.byteLength !== size || declared.value.indexEnd > size)
      return { ok: false, hint: 'container length does not match the uploaded byte count' };
    const prefix = new Uint8Array(declared.value.indexEnd);
    await file.read(prefix, 0, prefix.byteLength, 0);
    const index = decodeTapeContainerIndex(prefix, size);
    if (!index.ok) return { ok: false, hint: index.error.hint };

    const whole = createHash('sha256');
    const blobs = [...index.value.blobs]
      .map((blob) => ({ blob, start: index.value.payloadStart + blob.offset }))
      .sort((a, b) => a.start - b.start);
    const active: { blob: TapeBlobEntry; start: number; end: number; hash: Hash }[] = [];
    let next = 0;
    const window = new Uint8Array(Math.min(READ_WINDOW, Math.max(1, size)));
    for (let offset = 0; offset < size; offset += window.byteLength) {
      const length = Math.min(window.byteLength, size - offset);
      const { bytesRead } = await file.read(window, 0, length, offset);
      if (bytesRead !== length) return { ok: false, hint: 'container ended while reading' };
      const view = window.subarray(0, length);
      whole.update(view);
      const end = offset + length;
      while (next < blobs.length && (blobs[next]?.start ?? end) < end) {
        const entry = blobs[next++];
        if (entry === undefined) break;
        active.push({ ...entry, end: entry.start + entry.blob.length, hash: createHash('sha256') });
      }
      for (let i = active.length - 1; i >= 0; i--) {
        const entry = active[i];
        if (entry === undefined) continue;
        const from = Math.max(entry.start, offset) - offset;
        const to = Math.min(entry.end, end) - offset;
        if (to > from) entry.hash.update(view.subarray(from, to));
        if (entry.end <= end) {
          active.splice(i, 1);
          if (`sha256:${entry.hash.digest('hex')}` !== entry.blob.digest)
            return { ok: false, hint: `blob digest mismatch for ${entry.blob.hash}` };
        }
      }
    }
    // Blobs still open here are zero-length ones at the container end.
    const empty = `sha256:${createHash('sha256').digest('hex')}`;
    for (const entry of [
      ...active.map(({ blob }) => blob),
      ...blobs.slice(next).map(({ blob }) => blob),
    ]) {
      if (entry.length !== 0 || entry.digest !== empty)
        return { ok: false, hint: `blob digest mismatch for ${entry.hash}` };
    }
    return { ok: true, digest: `sha256:${whole.digest('hex')}`, bytes: size };
  } finally {
    await file.close();
  }
}
