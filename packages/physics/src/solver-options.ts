import { PhysicsError } from '@forgeax/engine-types';

/** Startup configuration for 3D physics plugins. */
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

const LEGACY_2D_STRING_VALUES = new Set(['2d', 'rapier2d', 'rapier-2d', 'dim2']);

/**
 * Reject legacy 2D physics configuration values explicitly so they are never silently
 * interpreted as 3D physics (D45).
 */
export function assertNoLegacy2DPhysicsConfig(config: unknown): void {
  if (config === undefined || config === null) return;
  if (typeof config === 'string') {
    if (LEGACY_2D_STRING_VALUES.has(config.toLowerCase())) {
      throw PhysicsError.fromDetail(
        'a 3D physics configuration (2D physics is retired)',
        { code: 'invalid-body-config', field: 'physics', value: config },
        '2D physics (rapier2d / World2D) was retired in Engine v5; migrate to 3D physics or remove the 2D configuration.',
      );
    }
    return;
  }
  if (typeof config !== 'object') return;
  const record = config as Record<string, unknown>;
  for (const key of ['dim', 'dimension', 'mode', 'backend', 'physics'] as const) {
    if (!(key in record)) continue;
    const raw = record[key];
    if (raw === 2 || (typeof raw === 'string' && LEGACY_2D_STRING_VALUES.has(raw.toLowerCase()))) {
      throw PhysicsError.fromDetail(
        'a 3D physics configuration (2D physics is retired)',
        { code: 'invalid-body-config', field: key, value: raw },
        '2D physics (rapier2d / World2D) was retired in Engine v5; migrate to 3D physics or remove the 2D configuration.',
      );
    }
  }
  if ('gravity' in record && record.gravity !== undefined) {
    const g = record.gravity;
    if (Array.isArray(g) && g.length === 2) {
      throw PhysicsError.fromDetail(
        'a 3D gravity vector [x, y, z] (2D gravity is retired)',
        { code: 'invalid-body-config', field: 'gravity', value: g },
        '2D physics was retired in Engine v5; provide a 3-component [x, y, z] gravity vector for 3D physics.',
      );
    }
    if (
      typeof g === 'object' &&
      g !== null &&
      !Array.isArray(g) &&
      'x' in g &&
      'y' in g &&
      !('z' in g)
    ) {
      throw PhysicsError.fromDetail(
        'a 3D gravity vector { x, y, z } (2D gravity is retired)',
        { code: 'invalid-body-config', field: 'gravity', value: g },
        '2D physics was retired in Engine v5; provide a 3D { x, y, z } gravity vector.',
      );
    }
  }
}
