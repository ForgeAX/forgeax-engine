import { err, ok, type Result } from '@forgeax/engine-types';
import { type RustBrepContinuityReport, rustBrepMeasureContinuity } from '@forgeax/modeling-kernel';
import type { ModelingError } from '../errors';
import { unwrapBrepDomain } from './ops';
import { precheckJsShape } from './structure';
import { brepError, type Shape } from './types';
import type { P3 } from './vec';

/**
 * How well two faces join along an edge, worst to best:
 * `open` the two faces do not meet; `G0` they meet in a crease; `G1` the normals agree;
 * `G2` the normals and the normal curvature across the edge agree.
 */
export type Continuity = 'open' | 'G0' | 'G1' | 'G2';

export interface ContinuityOptions {
  /** Face-to-face distance above which an edge is `open`; default `shape.maxTol`. */
  readonly gapTol?: number;
  /** Normal angle in radians above which an edge is a crease (`G0`); default 1e-4. */
  readonly angleTol?: number;
  /** Relative cross-edge normal curvature difference above which a tangent edge is only `G1`; default 0.02. */
  readonly curvatureTol?: number;
  /** Samples per edge, at the midpoints of equal parameter intervals; default 9. */
  readonly samples?: number;
}

export interface ContinuitySample {
  /** Edge parameter. */
  readonly t: number;
  readonly point: P3;
  /** Distance between the two faces' surface points at the edge's pcurves. */
  readonly gap: number;
  /** Angle between the two outward face normals, radians. */
  readonly angle: number;
  /** Signed normal curvature across the edge on each face (positive where the outward normal diverges, convex); undefined at a degenerate parametrisation. */
  readonly curvature: readonly [number, number] | undefined;
  readonly grade: Continuity;
}

export interface EdgeContinuity {
  readonly edge: number;
  readonly faces: readonly [number, number];
  /** Both uses belong to one face (a periodic seam). */
  readonly seam: boolean;
  /** The worst sample's grade. */
  readonly grade: Continuity;
  readonly gap: number;
  readonly angle: number;
  /** Largest absolute curvature difference over the samples that could evaluate curvature. */
  readonly curvatureJump: number | undefined;
  /** Samples whose curvature could not be evaluated; they count as `G1` at best. */
  readonly unevaluated: number;
  readonly samples: readonly ContinuitySample[];
}

export interface ContinuitySkip {
  readonly edge: number;
  readonly reason: 'boundary' | 'non-manifold' | 'degenerate';
}

export interface ContinuityReport {
  readonly edges: readonly EdgeContinuity[];
  /** Edges that carry no pair of faces to compare. */
  readonly skipped: readonly ContinuitySkip[];
  readonly counts: Readonly<Record<Continuity, number>>;
}

function normalizeReport(raw: RustBrepContinuityReport): ContinuityReport {
  return {
    edges: raw.edges.map((e) => ({
      edge: e.edge,
      faces: e.faces,
      seam: e.seam,
      grade: e.grade,
      gap: e.gap,
      angle: e.angle,
      curvatureJump: e.curvatureJump,
      unevaluated: e.unevaluated,
      samples: e.samples.map((s) => ({
        t: s.t,
        point: s.point,
        gap: s.gap,
        angle: s.angle,
        curvature: s.curvature,
        grade: s.grade,
      })),
    })),
    skipped: raw.skipped,
    counts: raw.counts,
  };
}

/**
 * Per edge G0 / G1 / G2 measure straight from the exact surfaces and pcurves, never a tessellation.
 * G2 compares the normal curvature of each face in the direction across the edge, the usual cross-boundary
 * curvature continuity; it is a measurement at sample points, not a proof between them.
 */
export function measureContinuity(
  shape: Shape,
  options: ContinuityOptions = {},
): Result<ContinuityReport, ModelingError> {
  const guard = precheckJsShape(shape);
  if (guard !== undefined) return err(brepError(guard.code, guard.message, guard.ids));
  const res = unwrapBrepDomain(rustBrepMeasureContinuity(shape, options));
  return res.ok ? ok(normalizeReport(res.value)) : res;
}
