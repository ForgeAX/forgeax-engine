import type { Result } from '@forgeax/engine-types';
import {
  rustBrepClearanceBetween,
  rustBrepClosestOnEdge,
  rustBrepClosestOnFace,
  rustBrepClosestOnShape,
  rustBrepSectionByPlane,
  rustBrepShapeDistance,
  rustBrepShapeLowerBound,
  rustBrepSignedDistance,
  rustBrepSilhouette,
} from '@forgeax/modeling-kernel';
import type { ModelingError } from '../errors';
import { unwrapBrepDomain } from './ops';
import { brepFail, type Shape } from './types';
import type { P2, P3 } from './vec';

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

/**
 * `clear`: the solids are apart by `gap > touch`. `touching`: the surfaces meet within the shapes'
 * tolerance and no sampled boundary point of either lies inside the other. `interfering`: a sampled
 * boundary point of one lies strictly inside the other, `depth` deep. `contained`: one solid lies
 * wholly inside the other with `gap` between the surfaces.
 */
export type ClearanceKind = 'clear' | 'touching' | 'interfering' | 'contained';

export interface Clearance {
  readonly kind: ClearanceKind;
  /** Minimum surface-to-surface distance (witness points `pointA`, `pointB`); 0 when the surfaces meet. */
  readonly gap: number;
  /** `gap` lies in `[gap - errorBound, gap]`. */
  readonly errorBound: number;
  readonly pointA: P3;
  readonly pointB: P3;
  readonly footA: Foot;
  readonly footB: Foot;
  /**
   * Lower bound of how far the sampled boundary reaches into the other solid (0 unless `interfering`);
   * a certificate that the overlap is at least this deep, not the minimum translation distance.
   */
  readonly depth: number;
  /** The sampled boundary point that attains `depth`, with the shape whose surface it lies on. */
  readonly deepest: { readonly point: P3; readonly of: 'a' | 'b' } | undefined;
  readonly samples: number;
}

export interface ClearanceOptions extends SearchOptions {
  /** Piece-split levels used to sample each boundary (default 3). */
  readonly sampleDepth?: number;
}

/**
 * Minimum distance between two closed solids with witness points, and whether they are clear, touching,
 * interfering or nested, delegated to the Rust/WASM kernel.
 */
export function clearanceBetween(
  a: Shape,
  b: Shape,
  options?: ClearanceOptions,
): Result<Clearance, ModelingError> {
  return unwrapBrepDomain(rustBrepClearanceBetween(a, b, options));
}

export interface FaceCurve {
  readonly face: number;
  readonly uv: readonly P2[];
  readonly points: readonly P3[];
  readonly closed: boolean;
}

export interface JoinedCurve {
  readonly points: readonly P3[];
  readonly closed: boolean;
  readonly faces: readonly number[];
}

export interface Plane {
  readonly origin: P3;
  readonly normal: P3;
}

export interface SectionOptions {
  /** Grid cells per side of each face's parameter box (default 64). */
  readonly resolution?: number;
  /** Largest vertex distance from the plane accepted for a coplanar face (default `shape.tol`). */
  readonly flatTol?: number;
}

export interface PlaneSection {
  readonly plane: Plane;
  /** The cut, with face curves joined across shared edges. */
  readonly curves: readonly JoinedCurve[];
  /** Faces that lie in the plane; they are reported, not turned into curves. */
  readonly coplanarFaces: readonly number[];
  /** Largest distance of a curve vertex from the plane (the vertices are bisected onto it). */
  readonly residual: number;
  /** Largest distance from the plane of a chord midpoint: sag of the polylines between vertices. */
  readonly chordResidual: number;
}

/** Traces the intersection of the plane with every face of the shape as polylines on the real surface. */
export function sectionByPlane(
  shape: Shape,
  plane: Plane,
  options: SectionOptions = {},
): Result<PlaneSection, ModelingError> {
  const res = options.resolution;
  if (res !== undefined && (!Number.isInteger(res) || res < 2 || res > 1024)) {
    return brepFail('brep-bad-argument', 'an integer resolution in [2, 1024]', {
      reason: 'section-resolution',
    });
  }
  return unwrapBrepDomain(rustBrepSectionByPlane(shape, plane, options));
}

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
