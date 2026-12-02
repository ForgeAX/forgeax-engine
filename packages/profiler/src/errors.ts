import type { ProfileResult, ProfileSource } from './types.js';

type ProfilerFailure<Code extends string, Detail> = Readonly<{
  code: Code;
  expected: string;
  hint: string;
  detail: Detail;
}>;

/** Structured profiler failure with a code-specific detail payload. */
export type ProfilerError =
  | ProfilerFailure<
      'capture-boundary-invalid',
      { readonly frameLimit: unknown; readonly eventLimit: unknown }
    >
  | ProfilerFailure<'capture-already-active', { readonly captureId: string }>
  | ProfilerFailure<'profiler-not-enabled', { readonly enabled: false }>
  | ProfilerFailure<
      'phase-catalog-conflict',
      {
        readonly source: ProfileSource;
        readonly expected: readonly string[];
        readonly actual: readonly string[];
      }
    >
  | ProfilerFailure<
      'phase-catalog-provider-failed',
      { readonly source: ProfileSource; readonly message: string }
    >
  | ProfilerFailure<
      'profile-source-failed',
      {
        readonly source: string;
        readonly phase: string;
        readonly frameId: number;
      }
    >
  | ProfilerFailure<'profile-sink-failed', { readonly message: string }>
  | ProfilerFailure<'capture-state-invalid', { readonly operation: string }>;

/** Closed expected-failure vocabulary derived from the public profiler error owner. */
export type ProfilerErrorCode = ProfilerError['code'];

/** Result shape returned by profiler operations. */
export type ProfilerResult<T> = ProfileResult<T, ProfilerError>;

export function boundaryError(frameLimit: unknown, eventLimit: unknown): ProfilerError {
  return {
    code: 'capture-boundary-invalid',
    expected: 'positive safe integer frameLimit and eventLimit',
    hint: 'Retry with finite positive safe integer limits.',
    detail: { frameLimit, eventLimit },
  };
}

export function stateError(operation: string): ProfilerError {
  return {
    code: 'capture-state-invalid',
    expected: 'an open capture session in the required phase state',
    hint: 'Finish the open phase or frame before continuing, then retry the operation.',
    detail: { operation },
  };
}
