import type {
  WaterBuoyancyCandidateTrace,
  WaterBuoyancyStep,
  WaterPontoonTrace,
  WaterQueryField,
  WaterQueryResult,
} from '@forgeax/engine/water';

export type WaterQueryResultForTrace = Omit<WaterQueryResult, 'valid'> & {
  readonly valid: readonly WaterQueryField[];
};
export type WaterPontoonTraceForTrace = Omit<WaterPontoonTrace, 'candidates'> & {
  readonly candidates: readonly WaterBuoyancyCandidateTrace[];
};
export type WaterBuoyancyStepForTrace = Omit<WaterBuoyancyStep, 'pontoons'> & {
  readonly pontoons: readonly WaterPontoonTraceForTrace[];
};

/** Copy the immutable field contract to an owned array for the saved trace. */
export function snapshotWaterQueryResultForTrace(
  result: WaterQueryResult,
): WaterQueryResultForTrace {
  return { ...result, valid: [...result.valid] };
}

/** Preserve the full step and candidate evidence while detaching mutable containers. */
export function snapshotWaterBuoyancyStepForTrace(
  step: WaterBuoyancyStep,
): WaterBuoyancyStepForTrace {
  return {
    ...step,
    pontoons: step.pontoons.map((pontoon) => ({
      ...pontoon,
      candidates: pontoon.candidates.map((candidate) => ({ ...candidate })),
    })),
  };
}
