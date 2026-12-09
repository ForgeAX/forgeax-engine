import type {
  DirectionalShadowFilterLabel,
  DirectionalShadowQuality,
} from '../components/directional-shadow-filter';
import type {
  DirectionalShadowInspection,
  DirectionalShadowInspectionError,
  DirectionalShadowProfile,
} from '../inspection-types';

/** Backend admission inputs used by the Render candidate owner. */
export interface DirectionalShadowBackendAdmissionInput {
  readonly backendKind: 'webgpu' | 'wgpu-webgl2' | 'null';
  readonly requested: 'off' | DirectionalShadowFilterLabel;
  readonly candidate: 'accepted' | 'failed';
  readonly lastKnownGood?: DirectionalShadowFilterLabel | undefined;
}

/** Bounded, truthful Directional effective-profile projection. */
export interface DirectionalShadowBackendAdmission {
  readonly requested: 'off' | DirectionalShadowFilterLabel;
  readonly effective: 'off' | DirectionalShadowFilterLabel | 'rhi-null-structural';
  readonly status: 'accepted' | 'fallback' | 'rejected';
  readonly fallbackReason?: 'webgl2-unsupported' | 'rhi-null-structural' | 'candidate-failed';
  readonly lastKnownGood: boolean;
  readonly pixelEvidence: 'available' | 'not-available';
}

/**
 * Resolve a Directional profile only after the selected production candidate
 * has been admitted. RhiNull retains structural admission; capable candidate
 * failure retains a compatible LKG and never silently maps a failed PCSS
 * request to PCF.
 */
export function resolveDirectionalShadowBackendAdmission(
  input: DirectionalShadowBackendAdmissionInput,
): DirectionalShadowBackendAdmission {
  const { requested, backendKind, candidate, lastKnownGood } = input;
  if (requested === 'off') {
    return {
      requested: 'off',
      effective: 'off',
      status: 'accepted',
      lastKnownGood: false,
      pixelEvidence: 'not-available',
    };
  }
  if (backendKind === 'null') {
    return {
      requested,
      effective: 'rhi-null-structural',
      status: 'fallback',
      fallbackReason: 'rhi-null-structural',
      lastKnownGood: false,
      pixelEvidence: 'not-available',
    };
  }
  if (candidate === 'accepted') {
    return {
      requested,
      effective: requested,
      status: 'accepted',
      lastKnownGood: false,
      pixelEvidence: 'available',
    };
  }
  return {
    requested,
    effective: lastKnownGood ?? requested,
    status: 'rejected',
    fallbackReason: 'candidate-failed',
    lastKnownGood: lastKnownGood !== undefined,
    pixelEvidence: 'available',
  };
}

interface ShadowViewFacts {
  readonly cascadeCount: number;
  readonly mapSize: number;
  readonly shadowMapBytes: number;
  readonly writerPasses: number;
  readonly shadowAngularRadius?: number | undefined;
  readonly maxPenumbraTexels?: number | undefined;
  readonly deviceGeneration: number;
  readonly graphGeneration: number;
  readonly error?: DirectionalShadowInspectionError | undefined;
  readonly forwardReceiver?: Readonly<Record<string, unknown>> | undefined;
}

export interface DirectionalShadowInspectionSource extends ShadowViewFacts {
  readonly requested: DirectionalShadowProfile;
  readonly candidate: 'accepted' | 'failed';
  readonly lastKnownGood?: DirectionalShadowProfile | undefined;
  readonly shadowReady: boolean;
}

export interface DirectionalShadowInspectionInput extends ShadowViewFacts {
  readonly admission: DirectionalShadowBackendAdmission;
  readonly blockerTaps: number;
  readonly filterTapUpperBound: number;
  readonly seamTapUpperBound: number;
}

function deepFreeze<T>(value: T, seen = new WeakSet<object>()): T {
  if (value === null || typeof value !== 'object') return value;
  const object = value as object;
  if (seen.has(object)) return value;
  seen.add(object);
  for (const child of Object.values(object)) deepFreeze(child, seen);
  return Object.freeze(value);
}

/** Project the single bounded Directional inspection POD; no live handles leak. */
export function projectDirectionalShadowInspection(
  input: DirectionalShadowInspectionInput,
): DirectionalShadowInspection {
  return shadowInspection(
    input,
    input.admission,
    input.blockerTaps,
    input.filterTapUpperBound,
    input.seamTapUpperBound,
  );
}

function shadowInspection(
  input: ShadowViewFacts,
  admission: DirectionalShadowBackendAdmission,
  blockerTaps: number,
  filterTapUpperBound: number,
  seamTapUpperBound: number,
): DirectionalShadowInspection {
  return Object.freeze({
    ...(input.forwardReceiver === undefined
      ? {}
      : { forwardReceiver: deepFreeze({ ...input.forwardReceiver }) }),
    requested: admission.requested,
    effective: admission.effective,
    status: admission.status,
    ...(admission.fallbackReason === undefined ? {} : { fallbackReason: admission.fallbackReason }),
    lastKnownGood: admission.lastKnownGood,
    pixelEvidence: admission.pixelEvidence,
    cascadeCount: input.cascadeCount,
    mapSize: input.mapSize,
    shadowMapBytes: input.shadowMapBytes,
    writerPasses: input.writerPasses,
    blockerTaps,
    filterTapUpperBound,
    seamTapUpperBound,
    deviceGeneration: input.deviceGeneration,
    graphGeneration: input.graphGeneration,
    shadowAngularRadius: input.shadowAngularRadius,
    maxPenumbraTexels: input.maxPenumbraTexels,
    ...(input.error === undefined ? {} : { error: deepFreeze(input.error) }),
  });
}

export function directionalShadowProfileFromQuality(
  quality: DirectionalShadowQuality | undefined,
): DirectionalShadowProfile {
  if (quality === undefined) return 'off';
  if (quality.kind === 'pcf-soft') return 'pcfSoft';
  if (quality.kind === 'pcf-vogel') return 'pcfVogel';
  if (quality.kind === 'pcf') return `pcf${quality.kernel}` as 'pcf1' | 'pcf3' | 'pcf5';
  return quality.preset === 'medium' ? 'pcssMedium' : 'pcssHigh';
}

const FILTER_TAPS = {
  off: 1,
  pcf1: 1,
  pcf3: 9,
  pcf5: 25,
  pcfVogel: 5,
  pcfSoft: 16,
  pcssMedium: 16,
  pcssHigh: 32,
} satisfies Record<DirectionalShadowProfile, number>;

export function projectDirectionalShadowInspectionSource(
  input: DirectionalShadowInspectionSource,
): DirectionalShadowInspection {
  const configured = FILTER_TAPS[input.requested];
  const filterTaps = typeof configured === 'number' ? configured : 1;
  const pcss = input.requested === 'pcssMedium' || input.requested === 'pcssHigh';
  const admission: DirectionalShadowBackendAdmission = {
    requested: input.requested,
    effective:
      input.candidate === 'accepted' ? input.requested : (input.lastKnownGood ?? input.requested),
    status: input.candidate === 'accepted' ? 'accepted' : 'rejected',
    ...(input.candidate === 'failed' ? { fallbackReason: 'candidate-failed' as const } : {}),
    lastKnownGood: input.candidate === 'failed' && input.lastKnownGood !== undefined,
    pixelEvidence: input.shadowReady ? 'available' : 'not-available',
  };
  return shadowInspection(
    input,
    admission,
    pcss ? filterTaps / 2 : 0,
    filterTaps,
    pcss ? filterTaps * 3 : filterTaps,
  );
}
