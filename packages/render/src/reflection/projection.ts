import type { ReflectionProbeUpdateIntent } from '../components/reflection-probe';
import { pmremExtent } from '../ibl/pmrem';

export const REFLECTION_PROBE_BYTES_PER_TEXEL = 8;
export const DEFAULT_REFLECTION_PROBE_LIMITS = Object.freeze({
  maxProbes: 16,
  maxResolution: 256,
  maxBytes: 64 * 1024 * 1024,
});

export interface ReflectionProbeInput {
  readonly halfExtents: readonly [number, number, number];
  readonly priority: number;
  readonly intensity: number;
  readonly resolution: number;
  readonly boxProjection?: boolean;
}

export interface ReflectionProbeFact extends ReflectionProbeInput {
  readonly entityKey: number;
  readonly center: readonly [number, number, number];
  readonly revision: number;
  readonly updateIntent?: ReflectionProbeUpdateIntent;
  readonly invalidationVersion?: number;
}

export interface ReflectionProbeAdmissionLimits {
  readonly maxProbes?: number;
  readonly maxResolution?: number;
  readonly maxBytes?: number;
}

export interface ReflectionProbeInvalidInput {
  readonly code: 'reflection-probe-input-invalid';
  readonly field: string;
  readonly value: unknown;
  readonly expected: string;
}

export interface ReflectionProbeBudgetFailure {
  readonly code: 'reflection-probe-budget-exceeded';
  readonly requested: number;
  readonly activeCount: number;
  readonly activeBytes: number;
  readonly maxProbes: number;
  readonly maxBytes: number;
}

export type ReflectionProbeAdmission =
  | { readonly ok: true; readonly acceptedBytes: number }
  | { readonly ok: false; readonly error: ReflectionProbeBudgetFailure };

const invalidProbeInput = (field: string, value: unknown, expected: string) => ({
  ok: false as const,
  error: { code: 'reflection-probe-input-invalid' as const, field, value, expected },
});

export function validateReflectionProbeInput(
  input: ReflectionProbeInput,
): { readonly ok: true } | { readonly ok: false; readonly error: ReflectionProbeInvalidInput } {
  for (let index = 0; index < input.halfExtents.length; index += 1) {
    const value = input.halfExtents[index];
    if (value === undefined || !Number.isFinite(value) || value <= 0)
      return invalidProbeInput(`halfExtents[${index}]`, value, 'a finite number greater than zero');
  }
  if (!Number.isFinite(input.priority))
    return invalidProbeInput('priority', input.priority, 'a finite number');
  if (!Number.isFinite(input.intensity) || input.intensity < 0)
    return invalidProbeInput(
      'intensity',
      input.intensity,
      'a finite number greater than or equal to zero',
    );
  if (
    !Number.isInteger(input.resolution) ||
    input.resolution < 16 ||
    (input.resolution & (input.resolution - 1)) !== 0
  )
    return invalidProbeInput(
      'resolution',
      input.resolution,
      'a power of two of at least 16 pixels',
    );
  return { ok: true };
}

export function estimateReflectionProbeBytes(
  resolution: number,
  limits: ReflectionProbeAdmissionLimits = DEFAULT_REFLECTION_PROBE_LIMITS,
): number {
  const maxResolution = limits.maxResolution ?? DEFAULT_REFLECTION_PROBE_LIMITS.maxResolution;
  const clamped = Math.min(resolution, maxResolution);
  const extent = pmremExtent(clamped);
  // Raw capture with depth, two published/candidate atlases, and one scratch
  // atlas retained while the bounded filter progresses across frames.
  return (
    (clamped * clamped * 6 + extent.width * extent.height * 3) * REFLECTION_PROBE_BYTES_PER_TEXEL +
    clamped * clamped * 4
  );
}

export function admitReflectionProbe(
  input: ReflectionProbeInput,
  current: { readonly acceptedCount: number; readonly acceptedBytes: number },
  limits: ReflectionProbeAdmissionLimits = DEFAULT_REFLECTION_PROBE_LIMITS,
): ReflectionProbeAdmission {
  const maxProbes = limits.maxProbes ?? DEFAULT_REFLECTION_PROBE_LIMITS.maxProbes;
  const maxBytes = limits.maxBytes ?? DEFAULT_REFLECTION_PROBE_LIMITS.maxBytes;
  const maxResolution = limits.maxResolution ?? DEFAULT_REFLECTION_PROBE_LIMITS.maxResolution;
  const requested = estimateReflectionProbeBytes(input.resolution, { maxResolution });
  if (
    input.resolution > maxResolution ||
    current.acceptedCount >= maxProbes ||
    current.acceptedBytes + requested > maxBytes
  ) {
    return {
      ok: false,
      error: {
        code: 'reflection-probe-budget-exceeded',
        requested,
        activeCount: current.acceptedCount,
        activeBytes: current.acceptedBytes,
        maxProbes,
        maxBytes,
      },
    };
  }
  return { ok: true, acceptedBytes: current.acceptedBytes + requested };
}

export interface ReflectionProbeSelection {
  readonly kind: 'probe';
  readonly entityKey: number;
  readonly normalizedDistance: number;
}

export interface SkylightSelection {
  readonly kind: 'skylight';
}

export type ReflectionProbeSelectionResult = ReflectionProbeSelection | SkylightSelection;

export type ReflectionFallbackSource = 'probe' | 'skylight' | 'neutral';

function contains(fact: ReflectionProbeFact, point: readonly [number, number, number]): boolean {
  return fact.halfExtents.every((extent, axis) => {
    const center = fact.center[axis] ?? 0;
    const coordinate = point[axis] ?? 0;
    return Math.abs(coordinate - center) <= extent;
  });
}

function normalizedDistance(
  fact: ReflectionProbeFact,
  point: readonly [number, number, number],
): number {
  let squared = 0;
  for (let axis = 0; axis < 3; axis += 1) {
    const delta = (point[axis] ?? 0) - (fact.center[axis] ?? 0);
    const extent = fact.halfExtents[axis] ?? 1;
    squared += (delta / extent) ** 2;
  }
  return squared;
}

function isBetter(
  candidate: ReflectionProbeSelection,
  current: ReflectionProbeSelection,
  facts: readonly ReflectionProbeFact[],
): boolean {
  const candidateFact = facts.find((fact) => fact.entityKey === candidate.entityKey);
  const currentFact = facts.find((fact) => fact.entityKey === current.entityKey);
  if (candidateFact === undefined || currentFact === undefined) return false;
  if (candidateFact.priority !== currentFact.priority)
    return candidateFact.priority > currentFact.priority;
  if (candidate.normalizedDistance !== current.normalizedDistance) {
    return candidate.normalizedDistance < current.normalizedDistance;
  }
  return candidate.entityKey < current.entityKey;
}

export function selectReflectionProbe(
  facts: readonly ReflectionProbeFact[],
  primitiveCenter: readonly [number, number, number],
): ReflectionProbeSelectionResult {
  let selected: ReflectionProbeSelection | undefined;
  for (const fact of facts) {
    if (!contains(fact, primitiveCenter)) continue;
    const candidate: ReflectionProbeSelection = {
      kind: 'probe',
      entityKey: fact.entityKey,
      normalizedDistance: normalizedDistance(fact, primitiveCenter),
    };
    if (selected === undefined || isBetter(candidate, selected, facts)) selected = candidate;
  }
  return selected ?? { kind: 'skylight' };
}
