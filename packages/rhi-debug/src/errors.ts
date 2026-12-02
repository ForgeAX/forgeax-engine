// @forgeax/engine-rhi-debug/src/errors -- one closed core error union.

/// <reference types="@webgpu/types" />

import { err } from '@forgeax/engine-types';

/** The only error vocabulary crossing the RHI-debug core boundary. */
export type RhiDebugErrorCode = keyof RhiDebugDetailByCode;

export type CaptureStage = 'capture' | 'snapshot';

export interface CaptureFailureDetail {
  readonly stage: CaptureStage;
  readonly cause: string;
  readonly handleId?: string;
  readonly resourceKind?: 'buffer' | 'texture';
  readonly progress?: {
    readonly snapshotStage: 'queue-drain' | 'resource-readback' | 'resource-hash';
    readonly totalResources: number;
    readonly completedResources: number;
    readonly skippedResources: number;
    readonly currentHandleId: string | null;
    readonly currentKind: 'buffer' | 'texture' | null;
    readonly currentSizeBytes: number | null;
    readonly elapsedMs: number;
  };
}

export interface CaptureTimeoutDetail extends CaptureFailureDetail {
  readonly stage: 'snapshot';
  readonly timeoutMs: number;
}

export interface TapeFailureDetail {
  readonly stage: 'decode' | 'validate';
  readonly cause: string;
  readonly handleId?: string;
  readonly eventIndex?: number;
}

export interface TapeVersionDetail {
  readonly foundVersion: number;
  readonly expectedVersion: number;
}

export interface ReplayCapabilityFailureDetail {
  readonly stage: 'replay';
  readonly cause: string;
}

export interface ReplayEventFailureDetail {
  readonly eventIndex: number;
  readonly kind: string;
  readonly stage: string;
  readonly cause: string;
}

export interface ReplayPositionDetail {
  readonly requested: number;
  readonly available: number;
}

export interface ReadbackFailureDetail {
  readonly stage: 'readback';
  readonly cause: string;
  readonly phase?: 'copy' | 'map';
}

export interface ReadbackUnsupportedDetail {
  readonly stage: 'readback';
  readonly resourceId?: string;
  readonly format?: string;
  readonly reason: string;
}

type RhiDebugDetailByCode = {
  'capture-unavailable': CaptureFailureDetail;
  'capture-busy': CaptureFailureDetail;
  'capture-snapshot-failed': CaptureFailureDetail;
  'capture-timeout': CaptureTimeoutDetail;
  'tape-invalid': TapeFailureDetail;
  'tape-version-unsupported': TapeVersionDetail;
  'replay-capability-mismatch': ReplayCapabilityFailureDetail;
  'replay-event-failed': ReplayEventFailureDetail;
  'replay-position-invalid': ReplayPositionDetail;
  'readback-failed': ReadbackFailureDetail;
  'readback-unsupported': ReadbackUnsupportedDetail;
};

export type RhiDebugErrorFor<C extends RhiDebugErrorCode> = {
  readonly code: C;
  readonly expected: string;
  readonly hint: string;
  readonly detail: RhiDebugDetailByCode[C];
};

export type RhiDebugError = {
  [C in RhiDebugErrorCode]: RhiDebugErrorFor<C>;
}[RhiDebugErrorCode];

const EXPECTED_CAPTURE = 'a capture capability that can complete one bounded frame';
const EXPECTED_TAPE = 'a valid v7 RHI debug tape';
const EXPECTED_REPLAY = 'a fresh replay session with a valid workIndex';
const EXPECTED_READBACK = 'a supported readback target';

const EXPECTED_BY_CODE: Readonly<Record<RhiDebugErrorCode, string>> = {
  'capture-unavailable': EXPECTED_CAPTURE,
  'capture-busy': EXPECTED_CAPTURE,
  'capture-snapshot-failed': EXPECTED_CAPTURE,
  'capture-timeout': EXPECTED_CAPTURE,
  'tape-invalid': EXPECTED_TAPE,
  'tape-version-unsupported': EXPECTED_TAPE,
  'replay-capability-mismatch': EXPECTED_REPLAY,
  'replay-event-failed': EXPECTED_REPLAY,
  'replay-position-invalid': EXPECTED_REPLAY,
  'readback-failed': EXPECTED_READBACK,
  'readback-unsupported': EXPECTED_READBACK,
};

const HINT_BY_CODE: Readonly<Record<RhiDebugErrorCode, string>> = {
  'capture-unavailable': 'enable the single RHI capture capability and retry',
  'capture-busy': 'wait for the active capture to finish, then issue one new request',
  'capture-snapshot-failed':
    'inspect the snapshot stage and capture again after fixing the resource',
  'capture-timeout': 'increase the bounded timeout or capture again after the device becomes idle',
  'tape-invalid': 'obtain complete bytes and retry strict decoding; do not continue to replay',
  'tape-version-unsupported':
    'use the source revision/tool that produced this tape, or capture again on the current revision',
  'replay-capability-mismatch': 'use a fresh device satisfying the recorded RHI capabilities',
  'replay-event-failed': 'inspect eventIndex, kind, stage, and cause; later work is not valid',
  'replay-position-invalid': 'choose a workIndex present in FrameModel.works',
  'readback-failed': 'inspect the readback cause and retry on a live fresh replay session',
  'readback-unsupported':
    'inspect the descriptor or use a backend with the requested readback support',
};

export function createRhiDebugError<C extends RhiDebugErrorCode>(
  code: C,
  detail: RhiDebugDetailByCode[C],
): RhiDebugErrorFor<C> {
  return {
    code,
    expected: EXPECTED_BY_CODE[code],
    hint: HINT_BY_CODE[code],
    detail,
  };
}

export function debugFailure<C extends RhiDebugErrorCode>(
  code: C,
  detail: RhiDebugDetailByCode[C],
) {
  return err(createRhiDebugError(code, detail));
}

export function invalidTape(cause: string) {
  return debugFailure('tape-invalid', { stage: 'validate', cause });
}
