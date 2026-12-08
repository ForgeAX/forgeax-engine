import type { Result } from '@forgeax/engine-types';
import {
  rustBrepClosestOnEdge,
  rustBrepClosestOnFace,
  rustBrepClosestOnShape,
  rustBrepShapeDistance,
  rustBrepShapeLowerBound,
  rustBrepSignedDistance,
} from '@forgeax/modeling-kernel';
import type { ModelingError } from '../../errors';
import { unwrapBrepDomain } from '../ops';
import { brepFail, type Shape } from '../types';
import type { P3 } from '../vec';

/** Where a query result touches a Shape: a face at (u, v), an edge at parameter t, or a vertex. */
export type Foot =
  | {
      readonly kind: 'face';
      readonly id: number;
      readonly u: number;
      readonly v: number;
      readonly point: P3;
    }
  | { readonly kind: 'edge'; readonly id: number; readonly t: number; readonly point: P3 }
  | { readonly kind: 'vertex'; readonly id: number; readonly point: P3 };

export interface SearchOptions {
  /** Stop once the proven gap `upper - lower` is at most this (default `1e-9 * scale`). */
  readonly tol?: number;
  /** The widest gap accepted as a result when the work budget runs out (default `1e-5 * scale`). */
  readonly maxError?: number;
  /** Stop as soon as an actual pair of points at most this far apart is known. */
  readonly stopBelow?: number;
  /** Pair expansions before giving up (default 200000). */
  readonly budget?: number;
}

/** The nearest point of a face, an edge or a shape to a probe point. */
export interface Closest {
  readonly distance: number;
  /** The true distance lies in `[distance - errorBound, distance]`. */
  readonly errorBound: number;
  readonly point: P3;
  readonly foot: Foot;
  /** Piece-pair expansions the search spent (a cost figure, not a result). */
  readonly work: number;
}

export type Contact =
  | { readonly kind: 'separate' }
  /** The two surfaces meet within the shapes' tolerance; `gap` is the measured closest distance. */
  | { readonly kind: 'contact'; readonly gap: number }
  /** The surfaces are apart but one closed shape lies inside the other; `clearance` is the gap between them. */
  | { readonly kind: 'containment'; readonly inner: 'a' | 'b'; readonly clearance: number };

export interface ShapeDistance {
  /** 0 when the shapes touch or overlap (see `contact`), else the minimum surface distance. */
  readonly distance: number;
  readonly errorBound: number;
  readonly contact: Contact;
  readonly pointA: P3;
  readonly pointB: P3;
  readonly footA: Foot;
  readonly footB: Foot;
}

/** Distance to the closed shape's surface, negative inside; 0 within the shape's tolerance of the surface. */
export interface SignedDistance {
  readonly value: number;
  /** `|true value|` lies in `[|value| - errorBound, |value|]`. */
  readonly errorBound: number;
  readonly point: P3;
  readonly foot: Foot;
}

function rangeError(what: 'face' | 'edge', id: number): Result<never, ModelingError> {
  return brepFail('brep-index-range', `a ${what} index inside the shape`, {
    reason: 'distance-index',
    [what]: id,
  });
}

/** Closest point of one face (its trimmed interior and its boundary edges) to `p`. */
export function closestOnFace(
  shape: Shape,
  face: number,
  p: P3,
  _options?: SearchOptions,
): Result<Closest, ModelingError> {
  if (!Number.isInteger(face) || face < 0 || face >= shape.faces.length) {
    return rangeError('face', face);
  }
  return unwrapBrepDomain(rustBrepClosestOnFace(shape, face, p));
}

/** Closest point of one edge to `p`. */
export function closestOnEdge(
  shape: Shape,
  edge: number,
  p: P3,
  _options?: SearchOptions,
): Result<Closest, ModelingError> {
  if (!Number.isInteger(edge) || edge < 0 || edge >= shape.edges.length) {
    return rangeError('edge', edge);
  }
  return unwrapBrepDomain(rustBrepClosestOnEdge(shape, edge, p));
}

/** Closest point of the whole shape (surface, not solid) to `p`. */
export function closestOnShape(
  shape: Shape,
  p: P3,
  options?: SearchOptions,
): Result<Closest, ModelingError> {
  return unwrapBrepDomain(rustBrepClosestOnShape(shape, p, options?.tol ?? 0));
}

/** A rigorous lower bound of the distance between two shapes: the nearest pair of root bounding boxes. */
export function shapeLowerBound(a: Shape, b: Shape): Result<number, ModelingError> {
  return unwrapBrepDomain(rustBrepShapeLowerBound(a, b));
}

/** Exact minimum distance and contact classification between two shapes. */
export function shapeDistance(
  a: Shape,
  b: Shape,
  options?: SearchOptions,
): Result<ShapeDistance, ModelingError> {
  return unwrapBrepDomain(rustBrepShapeDistance(a, b, options?.tol ?? 0));
}

/** Exact signed distance to a closed shape's surface (negative inside, 0 on surface, positive outside). */
export function signedDistance(
  shape: Shape,
  p: P3,
  options?: SearchOptions,
): Result<SignedDistance, ModelingError> {
  return unwrapBrepDomain(rustBrepSignedDistance(shape, p, options?.tol ?? 0));
}
