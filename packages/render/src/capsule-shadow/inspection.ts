import type { CapsuleShadowFallbackReason } from './world-capsules';

export interface CapsuleShadowInspection {
  readonly requested: number;
  readonly admitted: number;
  readonly capsuleCount: number;
  readonly droppedCapsules: number;
  readonly fallbacks: Readonly<Partial<Record<CapsuleShadowFallbackReason, number>>>;
  readonly tileCount: number;
  readonly tileOverflow: number;
}

export interface CapsuleShadowSubmission {
  readonly capsuleCount: number;
  readonly droppedCapsules: number;
  readonly tileCount: number;
  readonly tileOverflow: number;
}
