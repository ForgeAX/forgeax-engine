// @forgeax/engine-rhi-debug/src/recorder/session -- frame capture session owner.

/// <reference types="@webgpu/types" />

import { err, ok, type Result } from '@forgeax/engine-types';
import { createRhiDebugError, debugFailure, type RhiDebugError } from '../errors';
import type { TapeBlobCompression } from '../protocol/types';
import { assembleTapeAsync, type EncodedTape } from './assemble';
import { type DebugGpuRecorder, snapshotResourceBytes } from './core';

export interface CaptureFrameOptions {
  readonly snapshotTimeoutMs?: number;
  readonly byteBudget?: number;
  readonly signal?: AbortSignal;
  /**
   * Blob compression for container encoding. Defaults to `'auto'`.
   * Live loopback captures can pass `'none'` to avoid blocking the render thread
   * with synchronous pure-JS deflate on large GPU resource snapshots.
   */
  readonly compression?: TapeBlobCompression | 'auto';
  /**
   * Seed scope. Resources whose snapshot payload exceeds `maxResourceBytes`
   * are created unseeded on replay and marked `seed: 'omitted'` in the tape.
   */
  readonly seed?: { readonly maxResourceBytes?: number };
}

export interface RecorderOptions {
  readonly snapshotTimeoutMs?: number;
  readonly byteBudget?: number;
}

export interface RecorderAttachment {
  /** Existing request generation; loss and a new capture invalidate old references. */
  readonly captureGeneration: number;
  isRecordingCapture(generation: number): boolean;
  readPipelineReference(
    device: GPUDevice,
    pipeline: GPURenderPipeline,
    generation: number,
  ): { readonly captureGeneration: number; readonly handleId: string } | undefined;
  captureFrame(options?: CaptureFrameOptions): Promise<Result<EncodedTape, RhiDebugError>>;
  /** Capture 1-8 consecutive frames on the same recorder and seed boundary. */
  captureFrames?(
    frames: number,
    options?: CaptureFrameOptions,
  ): Promise<Result<EncodedTape, RhiDebugError>>;
  frameBoundary(): Promise<Result<void, RhiDebugError>>;
  deviceLost(): void;
  dispose(): Promise<Result<void, RhiDebugError>>;
}

type Phase = 'idle' | 'armed' | 'snapshotting' | 'recording' | 'disposed';

export function createRecorderSession(
  recorder: DebugGpuRecorder,
  options: RecorderOptions = {},
): RecorderAttachment {
  let phase: Phase = 'idle';
  let generation = 0;
  let active:
    | {
        readonly generation: number;
        readonly frames: number;
        readonly options: CaptureFrameOptions;
        readonly resolve: (result: Result<EncodedTape, RhiDebugError>) => void;
        readonly signal?: AbortSignal;
      }
    | undefined;

  const fail = <T>(
    code: 'capture-unavailable' | 'capture-busy',
    cause: string,
  ): Result<T, RhiDebugError> => debugFailure(code, { stage: 'capture', cause });

  const settle = (result: Result<EncodedTape, RhiDebugError>): void => {
    const request = active;
    if (request === undefined) return;
    active = undefined;
    if (!result.ok) generation += 1;
    request.signal?.removeEventListener('abort', abort);
    if (!result.ok && recorder.getState() === 'error') recorder.disposeError();
    phase = phase === 'disposed' ? 'disposed' : 'idle';
    request.resolve(result);
  };

  const abort = (): void => {
    if (active === undefined) return;
    recorder.transitionToError();
    settle(fail('capture-unavailable', 'capture request was aborted'));
  };

  const capture = (
    frames: number,
    captureOptions: CaptureFrameOptions = {},
  ): Promise<Result<EncodedTape, RhiDebugError>> => {
    if (!Number.isInteger(frames) || frames < 1 || frames > 8) {
      return Promise.resolve(
        fail('capture-unavailable', 'capture frames must be an integer from 1 to 8'),
      );
    }
    if (phase === 'disposed') {
      return Promise.resolve(fail('capture-unavailable', 'recorder is disposed'));
    }
    if (active !== undefined) {
      return Promise.resolve(fail('capture-busy', 'another capture is active'));
    }
    const signal = captureOptions.signal;
    if (signal?.aborted) {
      return Promise.resolve(fail('capture-unavailable', 'capture request was aborted'));
    }
    phase = 'armed';
    generation += 1;
    return new Promise<Result<EncodedTape, RhiDebugError>>((resolve) => {
      active = {
        generation,
        frames,
        options: captureOptions,
        resolve,
        ...(signal === undefined ? {} : { signal }),
      };
      signal?.addEventListener('abort', abort, { once: true });
    });
  };

  const attachment: RecorderAttachment = {
    get captureGeneration() {
      return generation;
    },
    isRecordingCapture(expected) {
      return phase === 'recording' && active?.generation === expected && generation === expected;
    },
    readPipelineReference(device, pipeline, expected) {
      if (!attachment.isRecordingCapture(expected)) return undefined;
      const handleId = recorder.lookupPipeline(device, pipeline);
      return handleId === undefined
        ? undefined
        : Object.freeze({ captureGeneration: expected, handleId });
    },
    captureFrame: (captureOptions) => capture(1, captureOptions),
    captureFrames: (frames, captureOptions) => capture(frames, captureOptions),
    async frameBoundary() {
      if (phase === 'disposed' || active === undefined) return ok(undefined);
      const request = active;
      if (request.generation !== generation) return ok(undefined);
      if (phase === 'armed') {
        const arm = recorder.arm(request.frames);
        if (!arm.ok) {
          const error = createRhiDebugError('capture-busy', {
            stage: 'capture',
            cause: arm.error.hint,
          });
          settle(err(error));
          return err(error);
        }
        phase = 'snapshotting';
        const result = await snapshotFrame(recorder, {
          snapshotTimeoutMs:
            request.options.snapshotTimeoutMs ?? options.snapshotTimeoutMs ?? 30_000,
          byteBudget: request.options.byteBudget ?? options.byteBudget ?? Number.MAX_SAFE_INTEGER,
          maxResourceBytes: request.options.seed?.maxResourceBytes ?? Number.POSITIVE_INFINITY,
        });
        if (active !== request || request.generation !== generation) return ok(undefined);
        if (!result.ok) {
          recorder.transitionToError();
          settle(err(result.error));
          return err(result.error);
        }
        phase = 'recording';
        return ok(undefined);
      }
      if (phase !== 'recording') return ok(undefined);
      recorder.onFrameEnd();
      if (recorder.getState() !== 'idle') return ok(undefined);
      const result = await assembleTapeAsync(
        recorder,
        request.options.compression === undefined
          ? undefined
          : { compression: request.options.compression },
      );
      recorder.releaseTape();
      settle(result);
      return result.ok ? ok(undefined) : err(result.error);
    },
    deviceLost() {
      generation += 1;
      recorder.transitionToError();
      recorder.resetForDeviceLoss();
      if (active !== undefined) {
        phase = 'idle';
        settle(fail('capture-unavailable', 'device loss invalidated the active generation'));
      } else if (phase !== 'disposed') {
        phase = 'idle';
      }
    },
    async dispose() {
      if (phase === 'disposed') return ok(undefined);
      if (active !== undefined) {
        recorder.transitionToError();
        settle(fail('capture-unavailable', 'recorder was disposed during capture'));
      }
      recorder.disposeError();
      recorder.unhook();
      generation += 1;
      phase = 'disposed';
      return ok(undefined);
    },
  };
  return attachment;
}

export function estimateSnapshotBytes(
  recorder: DebugGpuRecorder,
  maxResourceBytes = Infinity,
): number {
  let total = 0;
  for (const descriptor of recorder.descriptorTable().values()) {
    const bytes = snapshotResourceBytes(descriptor).payload;
    if (bytes <= maxResourceBytes) total += bytes;
  }
  return total;
}

export async function snapshotFrame(
  recorder: DebugGpuRecorder,
  options: {
    readonly snapshotTimeoutMs: number;
    readonly byteBudget: number;
    readonly maxResourceBytes?: number;
  },
): Promise<Result<void, RhiDebugError>> {
  const requiredBytes = Math.max(1, estimateSnapshotBytes(recorder, options.maxResourceBytes));
  if (requiredBytes > options.byteBudget) {
    return debugFailure('capture-snapshot-failed', {
      stage: 'snapshot',
      cause: `snapshot byte budget ${options.byteBudget} is smaller than the ${requiredBytes}-byte capture minimum`,
    });
  }
  try {
    const result = await recorder.snapshotAllLiveResources(
      options.snapshotTimeoutMs,
      options.maxResourceBytes,
    );
    return result.ok ? ok(undefined) : err(result.error);
  } catch (cause) {
    return debugFailure('capture-snapshot-failed', { stage: 'snapshot', cause: String(cause) });
  }
}

export { type EncodedTape, type TapeArtifact, tapeArtifact } from './assemble';
