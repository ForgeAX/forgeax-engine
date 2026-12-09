export type StandardLutResetReason = 'device-recovered' | 'resource-removed' | 'validation-failed';

/** Bounded preparation failure retained for recovery and detached inspection. */
export interface StandardLutFailure {
  readonly code: string;
  readonly expected: string;
  readonly hint: string;
  readonly detail: Readonly<Record<string, number | string | boolean>>;
}

export interface StandardLutState {
  readonly resident: string | null;
  readonly lastKnownGood: string | null;
  readonly sourceKey: string | null;
  readonly targetGeneration: number;
  readonly deviceEpoch: number;
  readonly recentFailure?: StandardLutFailure;
  readonly reset: readonly StandardLutResetReason[];
  readonly receipt: Readonly<{ frameId: number; committed: boolean }>;
}
