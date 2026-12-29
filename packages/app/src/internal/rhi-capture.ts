import type { FrameReceipt } from '@forgeax/engine-render';
import type {
  CaptureFrameOptions,
  EncodedTape,
  RecorderAttachment,
  RhiDebugError,
  TapeArtifact,
} from '@forgeax/engine-rhi-debug';
import type {
  BrowserArtifactRef,
  BrowserCaptureError,
  BrowserCaptureOptions,
} from '@forgeax/engine-rhi-debug/browser';
import { err, ok, type Result } from '@forgeax/engine-types';
import { getRhiDebugHostHooks } from '@forgeax/engine-types/internal/domain-hooks';
import type { FrameLoopHandle } from './frame-loop';

/** Construct a structured RHI Debug error without statically pulling `@forgeax/engine-rhi-debug`. */
export function makeRhiDebugError(
  code: 'capture-busy' | 'capture-unavailable',
  detail: { readonly stage: 'capture'; readonly cause: string },
): RhiDebugError {
  const hook = getRhiDebugHostHooks()?.createRhiDebugError;
  if (hook !== undefined) return hook(code, detail) as RhiDebugError;
  return {
    code,
    expected:
      code === 'capture-busy'
        ? 'one active RHI capture transaction at a time'
        : 'an attached RHI Debug recorder',
    hint:
      code === 'capture-busy'
        ? 'wait for the active capture transaction to finish before starting another'
        : `${detail.cause}; install rhiDebugPlugin() or enable FORGEAX_ENGINE_RHI_DEBUG=1`,
    detail: { code, ...detail },
  } as unknown as RhiDebugError;
}

/** A captured `.rhitape`: streamable chunks, lazy `digest` and `bytes`. */
export interface RhiTapeArtifactRef extends TapeArtifact {
  readonly kind: 'rhi-tape';
  readonly submittedFrame:
    | {
        readonly status: 'complete';
        readonly receipt: FrameReceipt;
        readonly captureGeneration: number;
      }
    | RhiRemoteCaptureCompletion;
}

/** Clone-safe facts for a receipt observed inside the Render Worker. */
export type RhiRemoteCaptureCompletion =
  | {
      readonly status: 'remote-complete';
      readonly receipt: {
        readonly frameId: number;
        readonly deviceGeneration: number;
        readonly graphGeneration?: number;
      };
      readonly captureGeneration: number;
      readonly gpuPassTiming?: import('@forgeax/engine-render').GpuPassTimingObservation;
    }
  | {
      readonly status: 'unavailable';
      readonly reason:
        | 'frame-unavailable'
        | 'multiple-submits'
        | 'capture-invalidated'
        | 'submit-failed';
    };

export interface RhiCapture {
  captureFrame(options?: CaptureFrameOptions): Promise<Result<RhiTapeArtifactRef, RhiDebugError>>;
  /** Resumable chunked upload to the RHI-debug dev transport. */
  upload(
    artifact: RhiTapeArtifactRef,
    options?: BrowserCaptureOptions,
  ): Promise<Result<BrowserArtifactRef, BrowserCaptureError>>;
}

export function uploadRhiTape(
  artifact: RhiTapeArtifactRef,
  options: BrowserCaptureOptions = {},
): Promise<Result<BrowserArtifactRef, BrowserCaptureError>> {
  const uploader = getRhiDebugHostHooks()?.uploadTape;
  if (uploader === undefined) {
    return Promise.resolve(
      err({
        code: 'browser-capture-transport-unavailable',
        expected: 'an installed RHI Debug upload hook',
        hint: 'install rhiDebugPlugin() or enable FORGEAX_ENGINE_RHI_DEBUG=1 before uploading a tape',
        detail: { stage: 'status', cause: 'rhi-debug upload hook is not installed' },
      } as unknown as BrowserCaptureError),
    );
  }
  return uploader(artifact, options) as Promise<Result<BrowserArtifactRef, BrowserCaptureError>>;
}

type CaptureResult = Result<EncodedTape, RhiDebugError>;
type CaptureFrameDriver = Pick<FrameLoopHandle, 'getState' | 'suspendScheduling' | 'stepFrame'> & {
  readonly subscribeSubmitted?: (listener: (receipt: FrameReceipt) => void) => () => void;
};

const captureDrivers = new WeakMap<RhiCapture, CaptureFrameDriver>();

export function createRhiCapture(attachment: RecorderAttachment): RhiCapture {
  let activeCapture: Promise<Result<RhiTapeArtifactRef, RhiDebugError>> | undefined;
  const capture: RhiCapture = {
    upload: uploadRhiTape,
    captureFrame(options) {
      const driver = captureDrivers.get(capture);
      if (driver === undefined) return captureAttachment(attachment, options);
      if (activeCapture !== undefined)
        return Promise.resolve(
          err(
            makeRhiDebugError('capture-busy', {
              stage: 'capture',
              cause: 'another App capture transaction is active',
            }),
          ),
        );
      const request = captureWithAppFrame(attachment, driver, options);
      activeCapture = request;
      void request.then(
        () => {
          if (activeCapture === request) activeCapture = undefined;
        },
        () => {
          if (activeCapture === request) activeCapture = undefined;
        },
      );
      return request;
    },
  };
  return capture;
}

/** Bind the App-owned frame authority to its host capture capability. */
export function bindRhiCaptureFrameDriver(capture: RhiCapture, driver: CaptureFrameDriver): void {
  captureDrivers.set(capture, driver);
}

/** Borrow the App submission boundary for browser-local surface snapshots. */
export function subscribeRhiCaptureSubmitted(
  capture: RhiCapture,
  listener: () => void,
): () => void {
  const driver = captureDrivers.get(capture);
  if (driver?.subscribeSubmitted === undefined)
    throw new Error('RHI capture has no App submission observer');
  return driver.subscribeSubmitted(listener);
}

async function captureAttachment(
  attachment: RecorderAttachment,
  options: CaptureFrameOptions | undefined,
): Promise<Result<RhiTapeArtifactRef, RhiDebugError>> {
  const result = await attachment.captureFrame(options);
  if (!result.ok) return result;
  return ok(toArtifact(result.value));
}

async function captureWithAppFrame(
  attachment: RecorderAttachment,
  driver: CaptureFrameDriver,
  options: CaptureFrameOptions | undefined,
): Promise<Result<RhiTapeArtifactRef, RhiDebugError>> {
  const state = driver.getState();
  if (state !== 'running' && state !== 'paused')
    return err(
      makeRhiDebugError('capture-unavailable', {
        stage: 'capture',
        cause: `App capture requires a running or paused frame loop, received '${state}'`,
      }),
    );
  if (options?.signal?.aborted) return captureAttachment(attachment, options);

  const resumeAfter = state === 'running';
  let resumeScheduling: (() => ReturnType<FrameLoopHandle['resume']>) | undefined;
  if (resumeAfter) {
    const suspended = driver.suspendScheduling();
    if (!suspended.ok)
      return err(
        makeRhiDebugError('capture-unavailable', {
          stage: 'capture',
          cause: `App capture could not suspend frame scheduling: ${describeFailure(suspended.error)}`,
        }),
      );
    resumeScheduling = suspended.value;
  }

  const controller = new AbortController();
  const abortFromUser = (): void => controller.abort();
  options?.signal?.addEventListener('abort', abortFromUser, { once: true });
  let captureResult: Promise<CaptureResult>;
  try {
    captureResult = attachment.captureFrame({
      ...(options ?? {}),
      signal: controller.signal,
    });
  } catch (cause: unknown) {
    options?.signal?.removeEventListener('abort', abortFromUser);
    resumeScheduling?.();
    return err(
      makeRhiDebugError('capture-unavailable', {
        stage: 'capture',
        cause: `App capture could not arm the recorder: ${describeFailure(cause)}`,
      }),
    );
  }

  const captureGeneration = attachment.captureGeneration;
  const receipts: FrameReceipt[] = [];
  let unsubscribe: (() => void) | undefined;
  let result: CaptureResult | undefined;
  let transactionError: RhiDebugError | undefined;
  try {
    const snapshot = await attachment.frameBoundary();
    const recording = snapshot.ok && attachment.isRecordingCapture(captureGeneration);
    if (recording)
      unsubscribe = driver.subscribeSubmitted?.((receipt) => {
        if (attachment.captureGeneration === captureGeneration && receipts.length < 2)
          receipts.push(receipt);
      });
    if (!recording) {
      result = await captureResult;
    } else if (options?.signal?.aborted) {
      controller.abort();
      result = await captureResult;
    } else if (resumeAfter) {
      // A running App must contribute its next ordinary frame to the tape.
      // `stepFrame(0)` would execute an artificial zero-delta update, which
      // may skip FixedUpdate/VFX work and makes the capture unrepresentative.
      // Release only the snapshot's scheduling suspension. The loop preserves
      // its accepted temporal baseline and excludes the snapshot wait from its
      // normal measured delta; public pause/resume remains a lifecycle reset.
      const resumed = resumeScheduling?.() ?? ok(undefined);
      resumeScheduling = undefined;
      if (!resumed.ok) {
        transactionError = makeRhiDebugError('capture-unavailable', {
          stage: 'capture',
          cause: `App capture could not restore frame scheduling: ${describeFailure(resumed.error)}`,
        });
        controller.abort();
        result = await captureResult;
      } else if (driver.getState() === 'running') {
        result = await captureResult;
      } else {
        transactionError = makeRhiDebugError('capture-unavailable', {
          stage: 'capture',
          cause: 'App lifecycle changed while the capture snapshot was pending',
        });
        controller.abort();
        result = await captureResult;
      }
    } else {
      const stepped = driver.stepFrame(0);
      if (!stepped.ok) {
        transactionError = makeRhiDebugError('capture-unavailable', {
          stage: 'capture',
          cause: `App capture frame failed: ${describeFailure(stepped.error)}`,
        });
        controller.abort();
        result = await captureResult;
      } else {
        result = await captureResult;
      }
    }
  } catch (cause: unknown) {
    transactionError = makeRhiDebugError('capture-unavailable', {
      stage: 'capture',
      cause: `App capture transaction failed: ${describeFailure(cause)}`,
    });
    controller.abort();
    result = await captureResult;
  } finally {
    unsubscribe?.();
    options?.signal?.removeEventListener('abort', abortFromUser);
    if (resumeScheduling !== undefined) {
      const resumed = resumeScheduling();
      if (!resumed.ok && transactionError === undefined)
        transactionError = makeRhiDebugError('capture-unavailable', {
          stage: 'capture',
          cause: `App capture could not restore frame scheduling: ${describeFailure(resumed.error)}`,
        });
    }
  }

  if (transactionError !== undefined) return err(transactionError);
  if (result === undefined) result = await captureResult;
  if (!result.ok) return result;
  let submittedFrame: RhiTapeArtifactRef['submittedFrame'];
  const receipt = receipts[0];
  if (receipts.length > 1)
    submittedFrame = Object.freeze({ status: 'unavailable', reason: 'multiple-submits' });
  else if (receipt === undefined)
    submittedFrame = Object.freeze({ status: 'unavailable', reason: 'frame-unavailable' });
  else {
    const completed = await receipt.completed;
    submittedFrame = !completed.ok
      ? Object.freeze({ status: 'unavailable', reason: 'submit-failed' })
      : attachment.captureGeneration !== captureGeneration || options?.signal?.aborted
        ? Object.freeze({ status: 'unavailable', reason: 'capture-invalidated' })
        : Object.freeze({ status: 'complete', receipt, captureGeneration });
  }
  return ok(toArtifact(result.value, submittedFrame));
}

function describeFailure(cause: unknown): string {
  if (typeof cause === 'string') return cause;
  if (cause instanceof Error) return cause.message;
  if (typeof cause === 'object' && cause !== null && 'hint' in cause) {
    const hint = (cause as { hint?: unknown }).hint;
    if (typeof hint === 'string') return hint;
  }
  return String(cause);
}

export function toArtifact(
  tape: TapeArtifact,
  submittedFrame: RhiTapeArtifactRef['submittedFrame'] = Object.freeze({
    status: 'unavailable',
    reason: 'frame-unavailable',
  }),
): RhiTapeArtifactRef {
  return {
    kind: 'rhi-tape',
    submittedFrame,
    byteLength: tape.byteLength,
    get digest() {
      return tape.digest;
    },
    get bytes() {
      return tape.bytes;
    },
    chunks: (chunkBytes) => tape.chunks(chunkBytes),
  };
}
