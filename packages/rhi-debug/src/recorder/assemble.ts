import { err, ok, type Result } from '@forgeax/engine-types';
import { debugFailure, type RhiDebugError } from '../errors';
import {
  concatParts,
  decodeTape,
  digestParts,
  encodeTapeParts,
  sliceParts,
} from '../protocol/codec';
import { createdHandles, handleAccess, resourceKindForEvent } from '../protocol/event-semantics';
import type { BootstrapResource, Tape as V7Tape } from '../protocol/types';
import type { DebugRhiInstance } from '../recorder';
import type { HandleId, RhiCallEvent } from '../types';
import type { RecordedFrame } from './core';

/**
 * A streamable `.rhitape` container. Buffers are borrowed, never copied:
 * `chunks()` yields bounded windows; `bytes` and `digest` are computed on
 * first access and cached.
 */
export interface TapeArtifact {
  readonly byteLength: number;
  /** SHA-256 of the whole container (`sha256:<hex>`), the artifact identity. */
  readonly digest: string;
  /** Contiguous container. Materializing costs one container-sized copy. */
  readonly bytes: Uint8Array;
  /** Ordered container windows of at most `chunkBytes`; views where possible. */
  chunks(chunkBytes: number): Iterable<{ readonly offset: number; readonly bytes: Uint8Array }>;
}

/** One captured container; decoding is lazy so ordinary uploads retain no raw blob pool. */
export interface EncodedTape extends TapeArtifact {
  readonly tape: V7Tape;
}

/** Wrap container parts (or one contiguous container) without copying them. */
export function tapeArtifact(
  parts: readonly Uint8Array[],
  byteLength = parts.reduce((sum, part) => sum + part.byteLength, 0),
): TapeArtifact {
  let digest: string | undefined;
  let bytes: Uint8Array | undefined = parts.length === 1 ? parts[0] : undefined;
  return {
    byteLength,
    get digest() {
      digest ??= digestParts(parts);
      return digest;
    },
    get bytes() {
      bytes ??= concatParts(parts, byteLength);
      return bytes;
    },
    chunks: (chunkBytes) => sliceParts(parts, chunkBytes),
  };
}

export function assembleTape(recorder: DebugRhiInstance): Result<EncodedTape, RhiDebugError> {
  const frame = recorder.readFrame();
  if (frame === undefined) {
    return debugFailure('capture-snapshot-failed', {
      stage: 'snapshot',
      cause: 'the recorder finalized without a frame event',
    });
  }
  if ('code' in frame) return err(frame);
  const tape = projectFrame(frame);
  const encoded = encodeTapeParts(tape, { contentHashes: true, compression: 'auto' });
  if (!encoded.ok) return err(encoded.error);
  const artifact = tapeArtifact(encoded.value.parts, encoded.value.byteLength);
  return ok(encodedCapture(artifact));
}

// This scope never closes over the recorder or its uncompressed tape.
function encodedCapture(artifact: TapeArtifact): EncodedTape {
  let decoded: V7Tape | undefined;
  return {
    get tape() {
      decoded ??= decodeTape(artifact.bytes).unwrap();
      return decoded;
    },
    byteLength: artifact.byteLength,
    get digest() {
      return artifact.digest;
    },
    get bytes() {
      return artifact.bytes;
    },
    chunks: (chunkBytes) => artifact.chunks(chunkBytes),
  };
}

function projectFrame(frame: RecordedFrame): V7Tape {
  const recipes = new Map<HandleId, RhiCallEvent>();
  const reachable = new Set<HandleId>();
  const initial = new Map<HandleId, string[]>();
  const keptHashes = new Set<string>();
  const events: RhiCallEvent[] = [];
  let beforeFrameMark = true;
  let built = false;
  for (const event of frame.prefix) record(event);
  for (const event of frame.events) record(event);

  function record(event: RhiCallEvent) {
    if (event.kind === 'frameMark') beforeFrameMark = false;
    if (event.kind === 'buildAccelerationStructures') built = true;
    if (event.kind === 'initialData') {
      if (beforeFrameMark) {
        const hashes = initial.get(event.handleId);
        if (hashes === undefined) initial.set(event.handleId, [event.dataHash]);
        else hashes.push(event.dataHash);
      }
      return;
    }
    // After an in-frame build, bindings of the rebuilt TLAS must stay in stream order.
    const inFrameBinding =
      built &&
      event.kind === 'createBindGroup' &&
      event.entries.some((entry) => entry.resourceKind === 'accelerationStructure');
    if (beforeFrameMark && !inFrameBinding) {
      const [id] = createdHandles(event);
      if (id !== undefined && frame.bootstrapCreates.get(id) !== undefined) {
        if (!recipes.has(id)) recipes.set(id, event);
        return;
      }
    }
    for (const id of handleAccess(event).read) reachable.add(id);
    if ('dataHash' in event && typeof event.dataHash === 'string') keptHashes.add(event.dataHash);
    events.push(event);
  }
  const bootstrap = buildBootstrap();
  const blobs: V7Tape['blobs'][number][] = [];
  for (const [hash, data] of frame.blobPool)
    if (keptHashes.has(hash))
      blobs.push({ hash, bytes: new Uint8Array(data), compression: 'none' });
  return {
    header: {
      formatVersion: 7,
      rhiCaps: { ...frame.caps },
      eventCount: events.length,
      blobCount: blobs.length,
    },
    bootstrap,
    events,
    blobs,
  };

  function buildBootstrap(): BootstrapResource[] {
    for (const id of reachable) {
      const recipe = recipes.get(id);
      if (recipe !== undefined)
        for (const dependency of handleAccess(recipe).read) reachable.add(dependency);
    }
    const bootstrap: BootstrapResource[] = [];
    for (const [handleId, recipe] of recipes) {
      if (!reachable.has(handleId)) continue;
      const kind = resourceKindForEvent(recipe.kind);
      if (kind === undefined) continue;
      const initialData: BootstrapResource['initialData'][number][] = [];
      for (const hash of initial.get(handleId) ?? []) {
        const blob = frame.blobPool.get(hash);
        if (blob === undefined) continue;
        keptHashes.add(hash);
        initialData.push({ hash, byteOffset: 0, byteLength: blob.byteLength });
      }
      bootstrap.push({
        handleId,
        kind,
        create: { ...recipe },
        initialData,
        ...(frame.omittedSeeds.has(handleId) ? { seed: 'omitted' as const } : {}),
      });
    }
    return bootstrap;
  }
}
