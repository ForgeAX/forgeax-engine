import { PhysicsError } from '@forgeax/engine-types';

/** Startup configuration shared by the 2D and 3D physics plugins. */
export interface PhysicsOptions {
  /** Global solver iterations per fixed step. Integer [1,32]; defaults to 4. */
  readonly solverIterations?: number;
  /** Apply the default two-step results look-behind on async solver backends. Defaults to true. */
  readonly asyncResultsInterpolation?: boolean;
  /** Permit Rapier native step timing leases; the native profiler is enabled only while a lease exists. Defaults to false. */
  readonly profileNativeStepTimings?: boolean;
  /** FXP1 batching policy: 'fxp1' (default O(1) batched FFI) or 'fine-grained' (L4 per-item FFI ablation). */
  readonly batchMode?: 'fxp1' | 'fine-grained';
  /** Force single-thread deterministic solver execution order. Defaults to false. */
  readonly deterministic?: boolean;
  /** Native SIMD width selection ('auto' | 'scalar' | 'simd4' | 'simd8') for L1/L2 ablation. */
  readonly simdMode?: 'auto' | 'scalar' | 'simd4' | 'simd8';
  /** Enable 4-wide SIMD soft-body constraint quads in native backend. Defaults to true. */
  readonly softSimdQuads?: boolean;
  /** Bounded Rayon worker thread count (0 = platform default, 1 = single-thread, 2/4/8 = L3 scaling). */
  readonly parallelThreads?: number;
  /** Minimum awake dynamic body threshold before waking Rayon threads. Defaults to 96. */
  readonly parallelBodyThreshold?: number;
}

function validateBooleanOption(
  field: 'asyncResultsInterpolation' | 'profileNativeStepTimings',
  value: boolean,
  hint: string,
): boolean {
  if (typeof value !== 'boolean')
    throw PhysicsError.fromDetail(
      `${field} is a boolean`,
      { code: 'invalid-body-config', field, value },
      hint,
    );
  return value;
}

export function validateAsyncResultsInterpolation(value = true): boolean {
  return validateBooleanOption(
    'asyncResultsInterpolation',
    value,
    'set the physics results interpolation policy to true or false',
  );
}

export function validateProfileNativeStepTimings(value = false): boolean {
  return validateBooleanOption(
    'profileNativeStepTimings',
    value,
    'set profileNativeStepTimings to true or false',
  );
}

/** Validate before allocating a native World; never silently clamp authored precision. */
export function validateSolverIterations(value = 4): number {
  if (!Number.isInteger(value) || value < 1 || value > 32)
    throw PhysicsError.fromDetail(
      'solverIterations is an integer in [1,32]',
      { code: 'invalid-body-config', field: 'solverIterations', value },
      'set physics plugin solverIterations to an integer in [1,32], or omit it for 4',
    );
  return value;
}
