import { err, ok, type Result } from '@forgeax/engine-types';
import { cos, sin } from '../dmath';
import type { ModelingError } from '../errors';
import { pcurvePoint, pcurveTangent } from './curves';
import { gridOf, integrate, isTrimEligibleGridFailure, loopSignedArea } from './faces';
import { structureError } from './structure';
import { surfaceDerivatives, surfacePoint } from './surfaces';
import { brepFail, type Coedge, type Face, type Shape, type Surface } from './types';
import { cross3, dot3, len3, type P3 } from './vec';

export interface FaceMeasure {
  readonly area: number;
  /** Signed contribution to the enclosed volume, `(1/3) int p . n dA` along the oriented normal. */
  readonly volume: number;
}

export interface Measure {
  readonly area: number;
  readonly volume: number;
  readonly centroid: P3 | null;
  readonly faces: readonly FaceMeasure[];
  readonly shells: readonly FaceMeasure[];
}

export interface TrimmedFaceMeasure {
  readonly area: number;
  readonly volume: number;
  /** Signed first volume moment about the world coordinate planes. */
  readonly moment: P3;
}

type Field = 'area' | 'volume' | 0 | 1 | 2;

const lengthPiece = (s: Surface): number | undefined =>
  s.kind === 'plane' ? Number.POSITIVE_INFINITY : undefined;

const gridPiece = (s: Surface): number | undefined =>
  s.kind === 'cylinder' || s.kind === 'cone' ? Number.POSITIVE_INFINITY : undefined;

function boundaryPiece(surface: Surface, pcurve: Coedge['pcurve']): number | undefined {
  if (pcurve.kind !== 'line') return undefined;
  if (surface.kind === 'plane') return Number.POSITIVE_INFINITY;
  if ((surface.kind === 'cylinder' || surface.kind === 'cone') && pcurve.d[0] === 0) {
    return Number.POSITIVE_INFINITY;
  }
  return undefined;
}

function areaIntegral(surface: Surface, u: number, v: number): number {
  if (surface.kind === 'plane') {
    const { du, dv } = surfaceDerivatives(surface, u, v);
    return u * len3(cross3(du, dv));
  }
  if (surface.kind === 'cylinder') return surface.radius * u;
  if (surface.kind === 'cone') return u * (surface.radius + v * sin(surface.halfAngle));
  if (surface.kind === 'sphere') return surface.radius * surface.radius * u * cos(v);
  if (surface.kind === 'torus') return u * surface.minor * (surface.major + surface.minor * cos(v));
  return integrate(
    (s) => {
      const { du, dv } = surfaceDerivatives(surface, s, v);
      return len3(cross3(du, dv));
    },
    0,
    u,
  );
}

function potential(surface: Surface, u: number, v: number, field: Field): number {
  if (field === 'area') return areaIntegral(surface, u, v);
  if (field === 'volume') {
    return (
      integrate(
        (s) => {
          const { du, dv } = surfaceDerivatives(surface, s, v);
          return dot3(surfacePoint(surface, s, v), cross3(du, dv));
        },
        0,
        u,
        lengthPiece(surface),
      ) / 3
    );
  }
  return integrate(
    (s) => {
      const { du, dv } = surfaceDerivatives(surface, s, v);
      const pt = surfacePoint(surface, s, v);
      return (pt[field] * pt[field] * cross3(du, dv)[field]) / 2;
    },
    0,
    u,
    lengthPiece(surface),
  );
}

function boundaryIntegral(
  shape: Shape,
  surface: Surface,
  coedgeIndex: number,
  field: Field,
): number {
  const coedge = shape.coedges[coedgeIndex] as Coedge;
  const edge = shape.edges[coedge.edge];
  if (edge === undefined || edge.curve < 0) return 0;
  const ta = coedge.reversed ? edge.t1 : edge.t0;
  const tb = coedge.reversed ? edge.t0 : edge.t1;
  return integrate(
    (t) => {
      const [u, v] = pcurvePoint(coedge.pcurve, t);
      return potential(surface, u, v, field) * pcurveTangent(coedge.pcurve, t)[1];
    },
    ta,
    tb,
    boundaryPiece(surface, coedge.pcurve),
  );
}

/** Oriented volume of a trimmed face: bit-equal to `measureTrimmedFace(...).volume`. */
export function measureTrimmedVolume(shape: Shape, faceIndex: number): number {
  const face = shape.faces[faceIndex] as Face;
  const surface = shape.surfaces[face.surface] as Surface;
  let volume = 0;
  for (const loopIndex of face.loops) {
    const loop = shape.loops[loopIndex];
    if (loop === undefined) continue;
    for (const ci of loop.coedges) volume += boundaryIntegral(shape, surface, ci, 'volume');
  }
  return (face.reversed ? -1 : 1) * volume;
}

/** Green-boundary integrals on the face's oriented loops, including every hole and degenerate trim. */
export function measureTrimmedFace(shape: Shape, faceIndex: number): TrimmedFaceMeasure {
  const face = shape.faces[faceIndex] as Face;
  const surface = shape.surfaces[face.surface] as Surface;
  let area = 0;
  let volume = 0;
  const moment: [number, number, number] = [0, 0, 0];
  for (const loopIndex of face.loops) {
    const loop = shape.loops[loopIndex];
    if (loop === undefined) continue;
    for (const ci of loop.coedges) {
      area += boundaryIntegral(shape, surface, ci, 'area');
      volume += boundaryIntegral(shape, surface, ci, 'volume');
      for (let axis = 0; axis < 3; axis++) {
        moment[axis] =
          (moment[axis] as number) + boundaryIntegral(shape, surface, ci, axis as 0 | 1 | 2);
      }
    }
  }
  const sign = face.reversed ? -1 : 1;
  return {
    area: Math.abs(area),
    volume: sign * volume,
    moment: [sign * moment[0], sign * moment[1], sign * moment[2]],
  };
}

function measurePlane(shape: Shape, face: Face, surface: Surface & { kind: 'plane' }): FaceMeasure {
  let area = 0;
  for (const l of face.loops)
    area += loopSignedArea(shape, (shape.loops[l] as Shape['loops'][number]).coedges);
  const sign = face.reversed ? -1 : 1;
  return {
    area: Math.abs(area),
    volume: (sign * dot3(surface.frame.o, surface.frame.z) * area) / 3,
  };
}

function gridInner(surface: Surface, u: number, v: number): [number, number] {
  const { du, dv } = surfaceDerivatives(surface, u, v);
  const n = cross3(du, dv);
  return [len3(n), dot3(surfacePoint(surface, u, v), n)];
}

function integrateGrid(
  shape: Shape,
  f: number,
  face: Face,
  surface: Surface,
  withArea: boolean,
): Result<FaceMeasure, ModelingError> {
  const grid = gridOf(shape, f);
  if (!grid.ok) return grid;
  const g = grid.value;
  const piece = gridPiece(surface);
  const area = withArea
    ? integrate((u) => integrate((v) => gridInner(surface, u, v)[0], g.v0, g.v1, piece), g.u0, g.u1)
    : 0;
  const flux = integrate(
    (u) => integrate((v) => gridInner(surface, u, v)[1], g.v0, g.v1, piece),
    g.u0,
    g.u1,
  );
  return ok({ area, volume: ((face.reversed ? -1 : 1) * flux) / 3 });
}

/** Shell volumes alone, without integrating area or moments. */
export function measureVolume(
  shape: Shape,
): Result<{ readonly volume: number; readonly shells: readonly number[] }, ModelingError> {
  const broken = structureError(shape);
  if (broken !== undefined) return err(broken);
  const faces: number[] = [];
  for (let f = 0; f < shape.faces.length; f++) {
    const face = shape.faces[f] as Face;
    const surface = shape.surfaces[face.surface] as Surface;
    if (surface.kind === 'plane') {
      faces.push(measurePlane(shape, face, surface).volume);
      continue;
    }
    const v = integrateGrid(shape, f, face, surface, false);
    if (v.ok) faces.push(v.value.volume);
    else if (isTrimEligibleGridFailure(v.error)) faces.push(measureTrimmedVolume(shape, f));
    else return brepFail('brep-face-unsupported', 'a measurable face', { face: f });
  }
  const shells = shape.shells.map((s) => s.faces.reduce((sum, f) => sum + (faces[f] as number), 0));
  return ok({ volume: shells.reduce((a, b) => a + b, 0), shells });
}

/** Closed-form area and divergence-theorem volume per face, summed per shell; no tessellation. */
export function measure(shape: Shape): Result<Measure, ModelingError> {
  const broken = structureError(shape);
  if (broken !== undefined) return err(broken);
  const faces: FaceMeasure[] = [];
  const moments: P3[] = [];
  for (let f = 0; f < shape.faces.length; f++) {
    const face = shape.faces[f] as Face;
    const surface = shape.surfaces[face.surface] as Surface;
    if (surface.kind === 'plane') {
      const trimmed = measureTrimmedFace(shape, f);
      faces.push({ area: trimmed.area, volume: measurePlane(shape, face, surface).volume });
      moments.push(trimmed.moment);
      continue;
    }
    const m = integrateGrid(shape, f, face, surface, true);
    if (m.ok) {
      faces.push(m.value);
      moments.push(measureTrimmedFace(shape, f).moment);
    } else if (isTrimEligibleGridFailure(m.error)) {
      const trimmed = measureTrimmedFace(shape, f);
      faces.push({ area: trimmed.area, volume: trimmed.volume });
      moments.push(trimmed.moment);
    } else {
      return brepFail('brep-face-unsupported', 'a measurable face', { face: f });
    }
  }
  const shells = shape.shells.map((s) => {
    let area = 0;
    let volume = 0;
    for (const f of s.faces) {
      area += (faces[f] as FaceMeasure).area;
      volume += (faces[f] as FaceMeasure).volume;
    }
    return { area, volume };
  });
  let area = 0;
  let volume = 0;
  let mx = 0;
  let my = 0;
  let mz = 0;
  for (const moment of moments) {
    mx += moment[0];
    my += moment[1];
    mz += moment[2];
  }
  for (const s of shells) {
    area += s.area;
    volume += s.volume;
  }
  const centroid: P3 | null = volume === 0 ? null : [mx / volume, my / volume, mz / volume];
  return ok({ area, volume, centroid, faces, shells });
}
