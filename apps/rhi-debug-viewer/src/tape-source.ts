import {
  decodeTape,
  decodeTapeAsync,
  type RhiDebugError,
  type Tape,
} from '@forgeax/engine-rhi-debug';
import { err, ok, type Result } from '@forgeax/engine-types';
import type { ViewerArtifactRef } from './viewer-model';

export interface LoadedTape {
  readonly tape: Tape;
  readonly artifactRef: ViewerArtifactRef;
}

export type TapeLoadError = RhiDebugError;

export function loadTapeFromBytes(bytes: Uint8Array): Result<Tape, TapeLoadError> {
  return decodeTape(bytes);
}

export async function loadTapeFromFile(file: File): Promise<Result<LoadedTape, TapeLoadError>> {
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const [tape, digest] = await Promise.all([decodeTapeAsync(bytes), digestBytes(bytes)]);
    if (!tape.ok) return tape;
    return ok({
      tape: tape.value,
      artifactRef: {
        kind: 'rhi-tape',
        digest,
        source: 'viewer.import',
        path: file.name,
      },
    });
  } catch (cause) {
    return err({
      code: 'tape-invalid',
      expected: 'a readable v7 RHI debug tape',
      hint: 'obtain complete .rhitape bytes and retry',
      detail: { stage: 'decode', cause: String(cause) },
    });
  }
}

export async function loadTapeFromFiles(
  files: readonly File[],
): Promise<Result<LoadedTape, TapeLoadError>> {
  if (files.length !== 1 || !files[0]?.name.endsWith('.rhitape')) {
    return err({
      code: 'tape-invalid',
      expected: 'exactly one .rhitape file',
      hint: 'drop exactly one v7 .rhitape artifact',
      detail: { stage: 'validate', cause: 'viewer import cardinality or extension mismatch' },
    });
  }
  return loadTapeFromFile(files[0]);
}

export async function loadTapeFromUrl(url: string): Promise<Result<LoadedTape, TapeLoadError>> {
  try {
    const response = await fetch(url);
    if (!response.ok) {
      return err({
        code: 'tape-invalid',
        expected: 'a fetchable v7 RHI debug tape',
        hint: 'verify the tape URL and retry',
        detail: { stage: 'decode', cause: `HTTP ${response.status}` },
      });
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    const [tape, digest] = await Promise.all([decodeTapeAsync(bytes), digestBytes(bytes)]);
    if (!tape.ok) return tape;
    return ok({
      tape: tape.value,
      artifactRef: {
        kind: 'rhi-tape',
        digest,
        source: 'viewer.url',
        path: url,
      },
    });
  } catch (cause) {
    return err({
      code: 'tape-invalid',
      expected: 'a fetchable v7 RHI debug tape',
      hint: 'verify the tape URL and retry',
      detail: { stage: 'decode', cause: String(cause) },
    });
  }
}

async function digestBytes(bytes: Uint8Array): Promise<string> {
  try {
    if (typeof globalThis.crypto?.subtle?.digest === 'function') {
      const digestInput =
        bytes.buffer instanceof ArrayBuffer &&
        bytes.byteOffset === 0 &&
        bytes.byteLength === bytes.buffer.byteLength
          ? (bytes as Uint8Array<ArrayBuffer>)
          : bytes.slice();
      const digest = await globalThis.crypto.subtle.digest('SHA-256', digestInput);
      return `sha256:${Array.from(new Uint8Array(digest), (value) => value.toString(16).padStart(2, '0')).join('')}`;
    }
  } catch {
    // Fall through to the deterministic local digest when Web Crypto is absent.
  }
  let hash = 2166136261;
  for (const value of bytes) {
    hash ^= value;
    hash = Math.imul(hash, 16777619);
  }
  return `fnv1a:${(hash >>> 0).toString(16)}`;
}
