// Audio error contracts.

import { DomainError } from './domain-error.js';
/** Closed `AudioErrorCode` union. */
export type AudioErrorCode = AudioErrorDetail['code'];

/** `context-creation-failed` payload: carries the original error reason. */
export interface AudioCtxCreationFailedDetail {
  readonly code: 'context-creation-failed';
  readonly reason: string;
}

/** `decode-failed` payload: carries the original decode error reason. */
export interface AudioDecodeFailedDetail {
  readonly code: 'decode-failed';
  readonly reason: string;
}

/** `context-suspended` payload: empty marker detail (no extra fields). */
export interface AudioCtxSuspendedDetail {
  readonly code: 'context-suspended';
}

/** `invalid-clip-handle` payload: carries the dangling handle identifier. */
export interface AudioInvalidClipHandleDetail {
  readonly code: 'invalid-clip-handle';
  readonly clipHandleId: number;
}

/** `bus-not-found` payload: carries the invalid bus name attempted. */
export interface AudioBusNotFoundDetail {
  readonly code: 'bus-not-found';
  readonly attemptedBus: string;
}

export type AudioErrorDetail =
  | {
      readonly code: 'stream-failed';
      readonly reason:
        | 'unsupported-format'
        | 'range-unsupported'
        | 'range-oversized'
        | 'integrity-failed'
        | 'network-failed'
        | 'budget-exceeded';
      readonly message: string;
    }
  | AudioCtxCreationFailedDetail
  | AudioDecodeFailedDetail
  | AudioCtxSuspendedDetail
  | AudioInvalidClipHandleDetail
  | AudioBusNotFoundDetail
  | { readonly code: 'control-failed'; readonly reason: string };

export class AudioError extends DomainError<AudioErrorCode, AudioErrorDetail> {
  static fromDetail(expected: string, detail: AudioErrorDetail, hint?: string): AudioError {
    return new AudioError({ code: detail.code, expected, detail, hint });
  }

  constructor(args: {
    code: AudioErrorCode;
    expected: string;
    hint?: string | undefined;
    detail?: AudioErrorDetail;
  }) {
    const hint = args.hint ?? AUDIO_ERROR_HINTS[args.code];
    super('AudioError', args.code, args.expected, hint, args.detail);
  }
}

export const AUDIO_ERROR_HINTS: Readonly<Record<AudioErrorCode, string>> = {
  'stream-failed':
    'inspect the stream source/Range host/byte budget and retry explicitly after repair',
  'control-failed':
    'wait for a retained source; use distinct nodes from the supplied Host context and a valid FFT size',
  'context-creation-failed':
    'check browser supports AudioContext; verify no privacy extension blocks audio; try reloading the page after user gesture',
  'decode-failed':
    'ensure audio file is a valid wav/mp3/ogg/flac at the GUID path; check file integrity (truncated or empty bytes)',
  'context-suspended':
    'call play after a user gesture (click/tap/keydown) to trigger AudioContext.resume(); if in iframe check sandbox attribute',
  'invalid-clip-handle':
    'verify clip was registered via AssetRegistry.register() before spawning AudioSource; inspect active handles via assetRegistry.inspect()',
  'bus-not-found': 'declare the bus ID in the accepted audio graph before playback',
};
