export interface TransmissionBackdropExtent {
  readonly width: number;
  readonly height: number;
}

export type TransmissionLifecycleState = 'inactive' | 'preparing' | 'active' | 'fallback';

export type TransmissionRecoveryState = 'steady' | 'rebuilding' | 'fallback' | 'device-lost';

export interface TransmissionCandidateAdmissionInspection {
  readonly status: string;
  readonly [key: string]: unknown;
}

export type TransmissionCapabilityFact =
  | 'format'
  | 'renderAttachment'
  | 'copySrc'
  | 'textureBinding'
  | 'mipView'
  | 'filteringSampler'
  | 'bindGroupLayout'
  | 'msaaResolve'
  | 'resourceCreation';

export type TransmissionCapabilityVerdict =
  | { readonly ok: true; readonly missing: readonly [] }
  | { readonly ok: false; readonly missing: readonly TransmissionCapabilityFact[] };

export interface TransmissionInspection {
  readonly activeCount: number;
  readonly needsRoughMips: boolean;
  readonly extent: TransmissionBackdropExtent;
  readonly format: string;
  /** Total resident mip levels, including level zero. */
  readonly mipCount: number;
  readonly bytes: number;
  readonly copyCount: number;
  readonly transmissionDrawCount: number;
  readonly fallbackCount: number;
  readonly generation: number;
  readonly singleLayer: true;
  readonly lifecycle: TransmissionLifecycleState;
  readonly lastKnownGood: boolean;
  readonly recovery: TransmissionRecoveryState;
  readonly capability: TransmissionCapabilityVerdict;
}
