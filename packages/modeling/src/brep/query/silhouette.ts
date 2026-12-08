import type { Result } from '@forgeax/engine-types';
import { rustBrepSilhouette } from '@forgeax/modeling-kernel';
import type { ModelingError } from '../../errors';
import { unwrapBrepDomain } from '../ops';
import type { Shape } from '../types';
import type { P3 } from '../vec';
import type { JoinedCurve } from './stitch';

/** An orthographic view along `direction` (from the viewer into the scene) or a perspective eye. */
export type Camera =
  | { readonly kind: 'orthographic'; readonly direction: P3 }
  | { readonly kind: 'perspective'; readonly eye: P3 };

export interface SilhouetteOptions {
  readonly resolution?: number;
  /** Samples per edge when classifying and emitting edge silhouettes (default 24). */
  readonly edgeSamples?: number;
}

export interface Silhouette {
  /** Smooth contours (the surface turns edge-on) joined across faces. */
  readonly contours: readonly JoinedCurve[];
  /** Edges whose two faces face opposite ways, and open boundary edges; polylines on the edge. */
  readonly edges: readonly (readonly P3[])[];
  /** Largest |n . view| at a contour vertex (near rounding: the vertices are bisected onto the contour). */
  readonly residual: number;
}

/** Extract smooth silhouette contours and sharp/open silhouette edges, delegated to Rust/WASM. */
export function silhouette(
  shape: Shape,
  camera: Camera,
  options: SilhouetteOptions = {},
): Result<Silhouette, ModelingError> {
  return unwrapBrepDomain(rustBrepSilhouette(shape, camera, options));
}
