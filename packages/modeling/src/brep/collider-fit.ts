import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type KernelResult,
  type RustBrepDomainOutcome,
  rustBrepColliderFit,
} from '@forgeax/modeling-kernel';
import { type ModelingError, type ModelingErrorCode, modelingError } from '../errors';
import { kernelErrorToModelingError } from '../mesh-store-rust';
import type { Shape } from './types';
import type { P3 } from './vec';

/**
 * Data-only fit of a B-rep shape by simple collider primitives. Nothing here
 * creates a physics collider; consumers decide whether a candidate is usable.
 * Volumes are exact (`measure`); deviations are measured over tessellated
 * surface samples, so they carry the tessellation error of `angle`.
 */
export interface ColliderFitOptions {
  /** Tessellation angle in radians; default pi / 64 (the normals-contract step). */
  readonly angle?: number;
  readonly chord?: number;
}

/**
 * `maxDeviation` is measured over the tessellated surface samples only. It is a sampled
 * diagnostic, not a Hausdorff bound: surface between samples is not measured, and it never
 * bounds the distance from the shape to the primitive. A box reports the largest distance from a
 * sample to its nearest box face, one-sided because the samples lie inside the box they define.
 * A sphere or capsule reports the largest absolute radial error. Do not use it as a guaranteed
 * fit tolerance.
 */
export type ColliderCandidate =
  | {
      readonly kind: 'box';
      readonly center: P3;
      readonly half: P3;
      readonly volumeRatio: number;
      readonly maxDeviation: number;
    }
  | {
      readonly kind: 'sphere';
      readonly center: P3;
      readonly radius: number;
      readonly volumeRatio: number;
      readonly maxDeviation: number;
    }
  | {
      readonly kind: 'capsule';
      readonly center: P3;
      readonly axis: 0 | 1 | 2;
      readonly radius: number;
      readonly halfLength: number;
      readonly volumeRatio: number;
      readonly maxDeviation: number;
    }
  | {
      /** Hull of the surface samples. Deviation is not reported: every sample is a hull generator. */
      readonly kind: 'convex-hull';
      readonly faces: number;
      readonly volumeRatio: number;
    };

export interface ColliderFitReport {
  readonly shapeVolume: number;
  readonly sampleCount: number;
  readonly candidates: readonly ColliderCandidate[];
}

function unwrapBrep<T>(res: KernelResult<RustBrepDomainOutcome<T>>): Result<T, ModelingError> {
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) {
    const e = res.value.error;
    return err(
      modelingError(e.code as ModelingErrorCode, e.expected, e.detail, e.hint ?? undefined),
    );
  }
  return ok(res.value.value);
}

/** Fit box, sphere, capsule, and convex-hull collider candidates to a B-rep shape, delegated to Rust/WASM. */
export function colliderFit(
  shape: Shape,
  options: ColliderFitOptions = {},
): Result<ColliderFitReport, ModelingError> {
  return unwrapBrep(rustBrepColliderFit(shape, options));
}
