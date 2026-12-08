import { rustBrepBoundaryDistance, rustBrepClassifyOnFace } from '@forgeax/modeling-kernel';
import { unwrapBrepDomain } from './ops';
import { surfaceDomain } from './surfaces';
import type { Shape, Surface } from './types';
import type { P2, P3 } from './vec';

/** Whole periods of the surface (0 = not periodic), as in `SurfaceDomain`. */
export interface TrimPeriods {
  readonly u: number;
  readonly v: number;
}

/**
 * E1b step 2: classify a 3D point against the trimmed domain of one face, delegated to Rust/WASM.
 */
export type TrimClass = 'in' | 'out' | 'on';

export interface FaceTrim {
  readonly shape: Shape;
  readonly face: number;
  readonly surface: Surface;
  readonly periods: TrimPeriods;
  readonly band: number;
}

const FAR_PROBE: P3 = [1e150, 1e150, 1e150];
const TINY_BAND = 1e-300;

/** The trim descriptor of face `f` of `shape`; `band` defaults to the shape tolerance. */
export function faceTrim(shape: Shape, f: number, band = shape.tol): FaceTrim {
  const face = shape.faces[f] as Shape['faces'][number];
  const surface = shape.surfaces[face.surface] as Surface;
  const dom = surfaceDomain(surface);
  return {
    shape,
    face: f,
    surface,
    periods: { u: dom.uPeriod, v: dom.vPeriod },
    band,
  };
}

/** Whether (u, v), on the periodic cover, lies inside the face's loops. */
export function inFaceUv(trim: FaceTrim, uv: P2): boolean {
  const res = unwrapBrepDomain(
    rustBrepClassifyOnFace(trim.shape, trim.face, FAR_PROBE, { band: TINY_BAND, uv }),
  );
  if (!res.ok) throw res.error;
  return res.value === 'in';
}

/** Distance from `p` to the nearest boundary edge whose box is within `limit`; `limit` when none is nearer. */
export function boundaryDistance(trim: FaceTrim, p: P3, limit: number): number {
  const res = unwrapBrepDomain(
    rustBrepBoundaryDistance(trim.shape, trim.face, p, limit, trim.band),
  );
  if (!res.ok) throw res.error;
  return res.value;
}

/**
 * Class of a 3D point on (or within tolerance of) the face's surface. `uv`, when given, is the
 * point's parameter on any sheet of the cover; otherwise the closest-point inverse supplies it.
 */
export function classifyOnFace(trim: FaceTrim, p: P3, uv?: P2): TrimClass {
  const res = unwrapBrepDomain(
    rustBrepClassifyOnFace(trim.shape, trim.face, p, {
      band: trim.band,
      ...(uv === undefined ? {} : { uv }),
    }),
  );
  if (!res.ok) throw res.error;
  return res.value;
}
