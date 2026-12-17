import { ok, type Result } from '@forgeax/engine-types';
import { atan2, cos, sin } from '../../../dmath';
import type { ModelingError } from '../../../errors';
import type { Tuple3 } from '../../../geom';
import { curveDerivatives } from '../../../nurbs';
import { curvePoint, surfaceDomain, wrapPeriod } from '../../surfaces';
import { brepFail, type Curve, type PCurve, type Surface } from '../../types';
import {
  cross3,
  dot3,
  len3,
  madd3,
  type P2,
  type P3,
  scale3,
  sub3,
  TWO_PI,
  unit3,
} from '../../vec';

type AnalyticSurface = Exclude<Surface, { readonly kind: 'nurbs' }>;
const PARALLEL = 1e-9;

export function pcurveTangent(p: PCurve, t: number): P2 {
  if (p.kind === 'nurbs') {
    const d = curveDerivatives(p.curve, t, 1)[1] as Tuple3;
    return [d[0], d[1]];
  }
  if (p.kind === 'line') return p.d;
  const a = p.dir * t + p.phase;
  return [-p.r * p.dir * sin(a), p.r * p.dir * cos(a)];
}

export function shiftPCurve(p: PCurve, du: number, dv: number): PCurve {
  if (du === 0 && dv === 0) return p;
  if (p.kind === 'nurbs') {
    const points = p.curve.points.map((q): Tuple3 => [q[0] + du, q[1] + dv, q[2]]);
    return { kind: 'nurbs', curve: { ...p.curve, points } };
  }
  return p.kind === 'line'
    ? { kind: 'line', o: [p.o[0] + du, p.o[1] + dv], d: p.d }
    : { ...p, c: [p.c[0] + du, p.c[1] + dv] };
}

function unsupported(surface: Surface, curve: Curve, why: string): Result<PCurve, ModelingError> {
  return brepFail('brep-pcurve-unsupported', `a closed-form pcurve (${why})`, {
    surface: surface.kind,
    curve: curve.kind,
  });
}

const parallel = (a: P3, b: P3): boolean => len3(cross3(a, b)) < PARALLEL;

function angleIn(s: AnalyticSurface, d: P3): number {
  return wrapPeriod(atan2(dot3(d, s.frame.y), dot3(d, s.frame.x)));
}

function horizontal(s: AnalyticSurface, p: P3): P3 {
  const d = sub3(p, s.frame.o);
  return sub3(d, scale3(s.frame.z, dot3(d, s.frame.z)));
}

function pcurveForLine(
  surface: AnalyticSurface,
  curve: Extract<Curve, { readonly kind: 'line' }>,
  t0: number,
  t1: number,
): Result<PCurve, ModelingError> {
  const f = surface.frame;
  const d = curve.d;
  const od = sub3(curve.o, f.o);
  if (surface.kind === 'plane') {
    return ok({ kind: 'line', o: [dot3(od, f.x), dot3(od, f.y)], d: [dot3(d, f.x), dot3(d, f.y)] });
  }
  if (surface.kind === 'cylinder') {
    if (!parallel(d, f.z)) return unsupported(surface, curve, 'line parallel to the axis');
    const h = horizontal(surface, madd3(curve.o, d, (t0 + t1) / 2));
    if (len3(h) < PARALLEL) return unsupported(surface, curve, 'line off the axis');
    return ok({ kind: 'line', o: [angleIn(surface, h), dot3(od, f.z)], d: [0, dot3(d, f.z)] });
  }
  if (surface.kind === 'cone') {
    const sa = sin(surface.halfAngle);
    const ca = cos(surface.halfAngle);
    let best = madd3(curve.o, d, t0);
    for (const t of [t1, (t0 + t1) / 2]) {
      const p = madd3(curve.o, d, t);
      if (len3(horizontal(surface, p)) > len3(horizontal(surface, best))) best = p;
    }
    const h = horizontal(surface, best);
    if (len3(h) < PARALLEL) return unsupported(surface, curve, 'line off the apex');
    const e = unit3(h);
    const g = madd3(scale3(e, sa), f.z, ca);
    if (Math.abs(Math.abs(dot3(d, g)) - 1) > PARALLEL) {
      return unsupported(surface, curve, 'generatrix of the cone');
    }
    return ok({
      kind: 'line',
      o: [angleIn(surface, e), dot3(od, f.z) / ca],
      d: [0, dot3(d, f.z) / ca],
    });
  }
  return unsupported(surface, curve, 'line on this surface');
}

function pcurveForAxialCircle(
  surface: Exclude<AnalyticSurface, { readonly kind: 'plane' }>,
  curve: Extract<Curve, { readonly kind: 'circle' }>,
  co: P3,
): Result<PCurve, ModelingError> {
  const f = surface.frame;
  const cf = curve.frame;
  const axial = len3(sub3(co, scale3(f.z, dot3(co, f.z)))) < PARALLEL * Math.max(1, len3(co));
  if (!axial) return unsupported(surface, curve, 'circle centered on the axis');
  const dir = dot3(cf.z, f.z) > 0 ? 1 : -1;
  const phase = angleIn(surface, cf.x);
  const h = dot3(co, f.z);
  const v =
    surface.kind === 'cylinder'
      ? h
      : surface.kind === 'sphere'
        ? atan2(h, curve.radius)
        : surface.kind === 'cone'
          ? h / cos(surface.halfAngle)
          : atan2(h, curve.radius - surface.major);
  return ok({ kind: 'line', o: [phase, v], d: [dir, 0] });
}

function pcurveForMeridianCircle(
  surface: Extract<AnalyticSurface, { readonly kind: 'sphere' | 'torus' }>,
  curve: Extract<Curve, { readonly kind: 'circle' }>,
  co: P3,
  t0: number,
  t1: number,
): Result<PCurve, ModelingError> {
  const f = surface.frame;
  const cf = curve.frame;
  if (Math.abs(dot3(cf.z, f.z)) > PARALLEL) return unsupported(surface, curve, 'meridian circle');
  let e: P3;
  if (surface.kind === 'sphere') {
    if (len3(co) > PARALLEL * Math.max(1, surface.radius))
      return unsupported(surface, curve, 'great circle');
    const h = horizontal(surface, curvePoint(curve, (t0 + t1) / 2));
    if (len3(h) < PARALLEL) return unsupported(surface, curve, 'arc away from the poles');
    e = unit3(h);
  } else {
    const h = horizontal(surface, cf.o);
    if (len3(h) < PARALLEL || Math.abs(dot3(co, f.z)) > PARALLEL * Math.max(1, surface.major)) {
      return unsupported(surface, curve, 'meridian circle of the tube');
    }
    e = unit3(h);
  }
  const ae = dot3(cf.x, e);
  const az = dot3(cf.x, f.z);
  const be = dot3(cf.y, e);
  const bz = dot3(cf.y, f.z);
  const s = ae * bz - az * be > 0 ? 1 : -1;
  let psi = atan2(az, ae);
  psi -= TWO_PI * Math.round((psi + (s * (t0 + t1)) / 2) / TWO_PI);
  if (surface.kind === 'sphere') {
    const lim = surfaceDomain(surface).vMax + PARALLEL;
    if (Math.abs(psi + s * t0) > lim || Math.abs(psi + s * t1) > lim) {
      return unsupported(surface, curve, 'arc within one half meridian');
    }
  }
  return ok({ kind: 'line', o: [angleIn(surface, e), psi], d: [0, s] });
}

export function pcurveFor(
  surface: Surface,
  curve: Curve,
  t0: number,
  t1: number,
): Result<PCurve, ModelingError> {
  if (surface.kind === 'nurbs') {
    return unsupported(surface, curve, 'a NURBS surface needs an explicit pcurve');
  }
  if (curve.kind === 'line') return pcurveForLine(surface, curve, t0, t1);
  if (curve.kind !== 'circle') return unsupported(surface, curve, 'circle or line');
  const f = surface.frame;
  const cf = curve.frame;
  const co = sub3(cf.o, f.o);
  if (surface.kind === 'plane') {
    if (!parallel(cf.z, f.z)) return unsupported(surface, curve, 'circle parallel to the plane');
    return ok({
      kind: 'circle',
      c: [dot3(co, f.x), dot3(co, f.y)],
      r: curve.radius,
      phase: atan2(dot3(cf.x, f.y), dot3(cf.x, f.x)),
      dir: dot3(cf.z, f.z) > 0 ? 1 : -1,
    });
  }
  if (parallel(cf.z, f.z)) return pcurveForAxialCircle(surface, curve, co);
  if (surface.kind !== 'sphere' && surface.kind !== 'torus') {
    return unsupported(surface, curve, 'circle about the axis');
  }
  return pcurveForMeridianCircle(surface, curve, co, t0, t1);
}
