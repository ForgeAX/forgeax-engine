import { err, type Result } from '@forgeax/engine-types';

/** The exact owning ECS World and complete generation-bearing entity handles. */
export interface PairIsolationInput {
  readonly worldIdentity: object;
  readonly entityA: number;
  readonly entityB: number;
}

/** One bounded reference to an exact body pair; repeated release is harmless. */
export interface PairIsolationLease {
  release(): Result<void, PairIsolationError>;
}

type PairIsolationErrorDetail = Readonly<{
  entityA: number;
  entityB: number;
  reason?: string;
  used?: number;
  limit?: number;
}>;

const PAIR_ISOLATION_DEFAULTS = {
  'pair-isolation-world-mismatch': [
    'an ECS-bound physics backend matching worldIdentity',
    'pass the owning World identity that registered this physics backend',
  ],
  'pair-isolation-entity-invalid': [
    'two distinct live non-negative entity handles in the owning World',
    'acquire pair isolation with two distinct live entity handles',
  ],
  'pair-isolation-body-unavailable': [
    'two synchronized native rigid bodies for the pair',
    'ensure both entities have synchronized rigid bodies before isolating them',
  ],
  'pair-isolation-backend-unavailable': [
    'a healthy active physics backend',
    'recover or recreate the physics backend before acquiring or releasing pair isolation',
  ],
  'pair-isolation-busy': [
    'an idle physics world outside active mutation or admission guards',
    'acquire or release pair isolation outside step or admission callbacks',
  ],
  'pair-isolation-budget-exceeded': [
    'pair isolation within the active isolation budget',
    'release unused pair isolation leases before acquiring new ones',
  ],
} as const;

export type PairIsolationErrorCode = keyof typeof PAIR_ISOLATION_DEFAULTS;

export class PairIsolationError extends Error {
  static fail(code: PairIsolationErrorCode, detail: PairIsolationErrorDetail) {
    const [expected, hint] = PAIR_ISOLATION_DEFAULTS[code];
    return err(new PairIsolationError(code, expected, hint, detail));
  }

  constructor(
    readonly code: PairIsolationErrorCode,
    readonly expected: string,
    readonly hint: string,
    readonly detail: PairIsolationErrorDetail,
  ) {
    super(`${code}: ${expected}`);
    this.name = 'PairIsolationError';
    Object.freeze(detail);
  }
}
