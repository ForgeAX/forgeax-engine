import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type KernelResult,
  type RustBrepDomainOutcome,
  rustBrepSectionOf,
} from '@forgeax/modeling-kernel';
import { type ModelingError, type ModelingErrorCode, modelingError } from '../errors';
import { kernelErrorToModelingError } from '../mesh-store-rust';
import type { Element2 } from './section';
import type { Curve, Surface } from './types';
import type { P2, P3 } from './vec';

/** One side of an edge: the face's surface, its orientation, and the unit direction into the face across the edge. */
export interface BlendSide {
  readonly surface: Surface;
  readonly reversed: boolean;
  readonly inward: P3;
}

/**
 * The 2D section in which a blend between two analytic faces is solved in closed form.
 * `extrusion`: both faces are invariant along the line edge (planes containing it, cylinders parallel
 * to it); the section is the plane through `origin` normal to `axis`, with basis `x`, `y`.
 * `revolution`: both faces are invariant about the circle edge's axis; section coordinates are
 * (radius, height) in the half plane through `x`, measured from the circle center `origin` along `axis`.
 */
export interface Section {
  readonly family: 'extrusion' | 'revolution';
  readonly origin: P3;
  readonly axis: P3;
  readonly x: P3;
  readonly y: P3;
  /** The edge curve; every blend curve keeps its parameter. */
  readonly edge: Curve;
  readonly a: Element2;
  readonly b: Element2;
  readonly ta: P2;
  readonly tb: P2;
  /** The edge point in section coordinates. */
  readonly at: P2;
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

/**
 * The closed-form section of an edge between two faces at edge parameter `t`, or `model-partial`
 * `blend-nonanalytic` when the pair is neither an extrusion nor a revolution pair.
 */
export function sectionOf(
  edge: Curve,
  t: number,
  a: BlendSide,
  b: BlendSide,
): Result<Section, ModelingError> {
  return unwrapBrep(rustBrepSectionOf(edge, t, a, b));
}
