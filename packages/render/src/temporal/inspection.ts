import type { Antialias } from '../components/camera';

export type TemporalAttemptState = 'idle' | 'pending' | 'committed' | 'reset' | 'aborted';

export type TemporalInspectionStatus =
  | 'authored-off'
  | 'available'
  | 'capability-unavailable'
  | 'temporal-degraded';

export interface TemporalResourceInspection {
  readonly active: number;
  readonly candidate: number;
  readonly retiring: number;
  readonly activeBytes: number;
  readonly candidateBytes: number;
  readonly retiringBytes: number;
}

export interface TemporalInspection {
  readonly mode: Antialias;
  /** Compatibility projection for temporal carriers; derived from this snapshot. */
  readonly status: 'off' | 'first-frame' | 'stable' | 'reset' | 'aborted';
  readonly historyAttempt: TemporalAttemptState;
  readonly epoch: number;
  readonly viewIdentity: string;
  readonly historyValid: boolean;
  readonly resetReason: string | undefined;
  readonly frameIndex: number;
  readonly historyBytes: number;
  readonly coverage: { readonly width: number; readonly height: number };
  readonly deviceGeneration: number;
  readonly resources: TemporalResourceInspection;
  readonly tsr?: {
    readonly historyScale: 1;
    readonly layout: 'fp16-guide-fp16-moire-separate-support';
    readonly analysisCapacity: { readonly width: number; readonly height: number };
    readonly committedInput: { readonly width: number; readonly height: number };
    readonly analysisValid: boolean;
  };
}
