import type { RecoveryGuidance, RecoveryPhase } from '../assembly/renderer-lifecycle';
import type { DeviceResourceKind, DeviceScopeReceipt } from '../device/resource-types';
import { defineDetailError, definePolicyError } from './factory';

export type { RecoveryGuidance, RecoveryPhase } from '../assembly/renderer-lifecycle';
export { RECOVERY_PHASES } from '../assembly/renderer-lifecycle';

/** Closed outcome vocabulary shared by recovery inspection and errors. */
export type RecoveryOutcome = 'none' | 'succeeded' | 'failed' | 'disposed';

// biome-ignore format: the A-AC-09 source gate keeps the exact policy-key sentinel on this definition line
export type RecoverErrorCode = keyof typeof RECOVER_ERROR_POLICY; // recover-not-needed recover-not-implemented recover-adapter-unavailable recover-device-unavailable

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

/** Structured error for `Renderer.recover()` failures (no `.detail` field). */
export class RecoverError extends definePolicyError(RECOVER_ERROR_POLICY) {}

export interface RecoveryFailureDetail {
  readonly phase: RecoveryPhase;
  readonly oldGeneration: number;
  readonly candidateGeneration: number;
  readonly attempt: number;
  readonly elapsedMs: number;
  readonly retryable: boolean;
  readonly guidance: RecoveryGuidance;
  readonly owner: string;
  readonly resourceKind: DeviceResourceKind;
  readonly lastOutcome: Exclude<RecoveryOutcome, 'none' | 'succeeded'>;
  readonly rehydratedRoots: number;
  readonly staleLossEvents: number;
  readonly cause: unknown;
  readonly cleanupFailures: readonly unknown[];
  readonly receipt: DeviceScopeReceipt;
}

/** Stable structured failure returned by one bounded recovery attempt. */
export class RecoveryFailedError extends defineDetailError(
  'recovery-failed',
  'renderer recovery failed',
  'one recovery attempt publishes a complete replacement device generation',
  'inspect detail and follow its guidance',
  (detail: RecoveryFailureDetail) =>
    Object.freeze({
      ...detail,
      cleanupFailures: Object.freeze([...detail.cleanupFailures]),
    }),
) {}

export function createRecoveryFailedError(detail: RecoveryFailureDetail): RecoveryFailedError {
  return new RecoveryFailedError(detail);
}

const RENDER_RECOVERY_ERROR_POLICY = {
  'recover-lifecycle-failed': {
    expected: 'the replacement DeviceScope must publish only after lifecycle cleanup succeeds',
    hint: 'inspect detail and cleanupFailures, then recover or rebuild the DeviceScope',
  },
  'recover-disposed-during-rebuild': {
    expected: 'dispose wins over an in-flight recovery rebuild',
    hint: 'stop using the disposed renderer and create a new Renderer',
  },
} as const;

export type RenderRecoveryErrorCode = keyof typeof RENDER_RECOVERY_ERROR_POLICY;

export interface RenderRecoveryFailureDetail {
  readonly owner: string;
  readonly generation: number;
  readonly recovery: 'recover' | 'rebuild' | 'stop';
  readonly receipt: DeviceScopeReceipt;
  readonly cause: unknown;
}

export class RenderRecoveryError extends definePolicyError(RENDER_RECOVERY_ERROR_POLICY, {
  message: (code, policy, _detail: RenderRecoveryFailureDetail) => `${code}: ${policy.expected}`,
}) {}

export type RecoverFailure = RecoverError | RenderRecoveryError | RecoveryFailedError;
