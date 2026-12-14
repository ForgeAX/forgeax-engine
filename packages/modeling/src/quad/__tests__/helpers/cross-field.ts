// Feature-aligned smoothest cross field (M3): Knoeppel, Crane, Pinkall, Schroeder, "Globally Optimal
// Direction Fields", ACM TOG 32(4):59, 2013. Delegates the 4-RoSy solve (conflict splitting, Levi-Civita
// transport, curvature alignment, zone pinning, sparse PCG / inverse power iteration, and singularity
// index theorem validation) to the Rust/WASM kernel (`@forgeax/modeling-kernel`).

import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type RustQuadErrorPayload,
  type RustZonePinOptions,
  type RustZonePinReport,
  rustQuadCrossField,
} from '@forgeax/modeling-kernel';
import { type ModelingError, type ModelingErrorCode, modelingError } from '../../../errors';
import { kernelErrorToModelingError } from '../../../mesh-store-rust';
import type { CrossField } from '../../remesh';
import type { FeatureOptions, TriMesh } from './trimesh';

export type ZonePinOptions = RustZonePinOptions;
export type ZonePinReport = RustZonePinReport;

export interface CrossFieldOptions extends FeatureOptions {
  /** Hold feature triangles at their edge direction (default true). `false` is the M3 falsifier. */
  readonly constrain?: boolean;
  /** Inverse power iterations for unconstrained components (default 300). */
  readonly maxEigenIterations?: number;
  /**
   * Curvature alignment weight w > 0 (default off), Knoeppel et al. sections 5 and 6.1.2: solve
   * (A - lambda_t M) u = M psi with lambda_t = -w / (total area) and psi the squared Hopf differential
   * (trace-free shape operator, Cohen-Steiner and Morvan edge dihedrals), M-normalized. Larger w
   * follows principal curvature directions more closely; umbilic regions (psi = 0) stay smoothest.
   */
  readonly curvatureAlignment?: number;
  /**
   * Zero-callback no-singularity zone pinning around hard-constraint loops, executed natively in Rust.
   */
  readonly zonePin?: ZonePinOptions;
}

export interface CrossFieldReport {
  /** Triangles split 1-to-3 at their centroid because two of their feature edges disagree mod 90 deg. */
  readonly splitTriangles: number;
  /** Original input triangle id for each refined triangle in `field.mesh`. */
  readonly splitMap?: Uint32Array;
  readonly featureEdges: number;
  readonly constrainedTriangles: number;
  readonly components: number;
  readonly solves: readonly {
    readonly kind: 'eigen' | 'dirichlet' | 'aligned';
    readonly triangles: number;
    readonly iterations: number;
    readonly residual: number;
  }[];
  /** E(u) for the normalized field. */
  readonly energy: number;
  readonly chi: number | null;
  readonly indexSum: number | null;
  /** Largest |index - nearest integer| before rounding (quarter turns); the rounding is validated against this. */
  readonly indexRounding: number;
  /** Angle between the field and each feature edge, over the triangles beside that edge (radians, mod 90 deg). */
  readonly featureAngleError: { readonly max: number; readonly samples: number };
  /** Present when `options.zonePin` was supplied. */
  readonly zonePin?: ZonePinReport;
}

export interface CrossFieldResult {
  readonly field: CrossField;
  readonly report: CrossFieldReport;
}

function quadErrorToModelingError(error: RustQuadErrorPayload): ModelingError {
  return modelingError(
    error.code as ModelingErrorCode,
    error.expected,
    error.detail,
    error.hint ?? undefined,
  );
}

/** Smoothest feature-aligned cross field on a closed or open triangle mesh. */
export function crossField(
  input: TriMesh,
  options: CrossFieldOptions = {},
): Result<CrossFieldResult, ModelingError> {
  const res = rustQuadCrossField(input, {
    ...(options.sharpDegrees === undefined ? {} : { sharpDegrees: options.sharpDegrees }),
    ...(options.edges === undefined ? {} : { edges: options.edges }),
    ...(options.constrain === undefined ? {} : { constrain: options.constrain }),
    ...(options.maxEigenIterations === undefined
      ? {}
      : { maxEigenIterations: options.maxEigenIterations }),
    ...(options.curvatureAlignment === undefined
      ? {}
      : { curvatureAlignment: options.curvatureAlignment }),
    ...(options.zonePin === undefined ? {} : { zonePin: options.zonePin }),
  });
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) return err(quadErrorToModelingError(res.value.error));
  return ok(res.value.value);
}
