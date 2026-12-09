import { err, ok, type Result } from '@forgeax/engine-types';
import { createRhiDebugError, type RhiDebugError } from '../errors';
import { type EncodedTape, tapeArtifact } from './assemble';
import type { RecorderAttachment } from './session';

export type KernelJournalReader = () =>
  | { readonly ok: true; readonly bytes: Uint8Array }
  | { readonly ok: false; readonly reason: string };

/**
 * The capture of a renderer that has no WebGPU device to record: a WebGL2 kernel on a host
 * without WebGPU. It follows the recorder's frame protocol (arm, a boundary opens the first
 * frame, each later boundary closes one), but the artifact is the kernel's call journal up to
 * the last captured frame. `forgeax rhi` re-executes a journal on a WebGPU kernel to obtain
 * the tape of that frame.
 */
export function createKernelJournalRecorder(read: KernelJournalReader): RecorderAttachment {
  let generation = 0;
  let state: 'idle' | 'armed' | 'recording' = 'idle';
  let framesLeft = 0;
  let settle: ((result: Result<EncodedTape, RhiDebugError>) => void) | undefined;
  const unavailable = (cause: string) =>
    err(createRhiDebugError('capture-unavailable', { stage: 'capture', cause }));
  const finish = (result: Result<EncodedTape, RhiDebugError>): void => {
    state = 'idle';
    const resolve = settle;
    settle = undefined;
    resolve?.(result);
  };
  const capture = (frames: number): Promise<Result<EncodedTape, RhiDebugError>> => {
    if (state !== 'idle')
      return Promise.resolve(
        err(
          createRhiDebugError('capture-busy', {
            stage: 'capture',
            cause: 'another kernel journal capture is active',
          }),
        ),
      );
    state = 'armed';
    framesLeft = Math.max(1, Math.floor(frames));
    generation += 1;
    return new Promise((resolve) => {
      settle = resolve;
    });
  };
  return {
    get backend(): never {
      throw new Error('a kernel journal records no RHI backend');
    },
    get captureGeneration() {
      return generation;
    },
    isRecordingCapture: (expected) => state === 'recording' && expected === generation,
    readPipelineReference: () => undefined,
    captureFrame: () => capture(1),
    captureFrames: (frames) => capture(frames),
    async frameBoundary() {
      if (state === 'armed') state = 'recording';
      else if (state === 'recording' && --framesLeft === 0) {
        const journal = read();
        finish(journal.ok ? ok(journalArtifact(journal.bytes)) : unavailable(journal.reason));
      }
      return ok(undefined);
    },
    deviceLost() {
      if (state !== 'idle') finish(unavailable('the device was lost during the capture'));
    },
    async dispose() {
      if (state !== 'idle') finish(unavailable('the recorder was disposed during the capture'));
      return ok(undefined);
    },
  };
}

function journalArtifact(bytes: Uint8Array): EncodedTape {
  const artifact = tapeArtifact([bytes], bytes.byteLength);
  return {
    byteLength: artifact.byteLength,
    get digest() {
      return artifact.digest;
    },
    get bytes() {
      return artifact.bytes;
    },
    chunks: (chunkBytes) => artifact.chunks(chunkBytes),
    get tape(): never {
      throw new Error('a kernel journal holds no decoded tape; re-execute it with forgeax rhi');
    },
  };
}
