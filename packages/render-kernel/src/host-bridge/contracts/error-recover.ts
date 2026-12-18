import { defineDetailError, definePolicyError } from './error-factory.js';
export type RecoveryOutcome = 'none' | 'succeeded' | 'failed' | 'disposed';
// biome-ignore format: the A-AC-09 source gate keeps the exact policy-key sentinel on this definition line
export type RecoverErrorCode = keyof typeof RECOVER_ERROR_POLICY;
const RECOVER_ERROR_POLICY = {
  'recover-not-needed': {
    message: 'recover-not-needed: renderer is not in a degraded state',
    expected:
      'renderer is healthy; use state() or inspect() to confirm degraded state before calling recover()',
    hint: 'use state() or inspect().state to confirm degraded state before calling recover()',
  },
  'recover-not-implemented': {
    message: 'recover-not-implemented: self-heal recovery is not yet implemented',
    expected: 'recovery is not yet implemented; self-heal lands in S5',
    hint: 'self-heal recovery lands in S5; inspect().state still reflects the lifecycle state',
  },
  'recover-adapter-unavailable': {
    message: 'recover-adapter-unavailable: requestAdapter returned no adapter during rebuild',
    expected: 'requestAdapter returned null; driver/GPU may have been reset',
    hint: 'retry recover() after a host-chosen delay; adapter availability is transient',
  },
  'recover-device-unavailable': {
    message: 'recover-device-unavailable: requestDevice failed or threw during rebuild',
    expected: 'requestDevice failed or threw',
    hint: 'retry recover() after a host-chosen delay; device creation is driver-dependent',
  },
} satisfies Readonly<
  Record<string, { readonly message: string; readonly expected: string; readonly hint: string }>
>;
export class RecoverError extends definePolicyError(RECOVER_ERROR_POLICY) {}
export interface RecoveryFailureDetail {
  readonly cleanupFailures: readonly unknown[];
  readonly [key: string]: unknown;
}
export class RecoveryFailedError extends defineDetailError(
  'recovery-failed',
  'recovery-failed',
  'recovery succeeds',
  'retry or recreate renderer',
  (d: RecoveryFailureDetail) =>
    Object.freeze({ ...d, cleanupFailures: Object.freeze([...d.cleanupFailures]) }),
) {}
