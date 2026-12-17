import type { VolumetricFogLightKind } from './capability';
import type { VolumeProjectorTuple } from './temporal';

export interface VolumeSelectedLightFacts {
  readonly entity: number;
  readonly kind: VolumetricFogLightKind;
  readonly revision: number;
  readonly shadowTile: number;
  readonly pointLightEntity?: number;
  readonly spotLightEntity?: number;
  readonly projector?: VolumeProjectorTuple;
}

export interface VolumeRecoveryState {
  readonly guid: string;
  readonly generation: number;
  readonly deviceEpoch: number;
  readonly status: 'accepted' | 'candidate' | 'degraded' | 'recovering';
  readonly candidateGeneration?: number;
  readonly candidateDigest?: string;
  readonly lkgGeneration?: number;
  readonly candidateFailure?:
    | 'submit-failed'
    | 'stale-generation'
    | 'missing-selected-light'
    | 'missing-shadow';
  readonly selectedLight?: VolumeSelectedLightFacts;
  readonly candidateSelectedLight?: VolumeSelectedLightFacts;
}
