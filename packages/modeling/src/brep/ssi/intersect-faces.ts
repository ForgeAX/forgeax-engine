import { ok, type Result } from '@forgeax/engine-types';
import { rustBrepSsiFaces } from '@forgeax/modeling-kernel';
import type { ModelingError } from '../../errors';
import { checkSurface, surfaceDomain } from '../../nurbs';
import { unwrapBrepDomain } from '../ops';
import { frameDefect } from '../surfaces';
import { brepFail, deepFreeze } from '../types';
import type { SsiFace, SsiOptions, SsiResult } from './types';

function boxError(face: SsiFace): string | undefined {
  const b = face.bounds;
  if (b === undefined) return undefined;
  const pair = (x: unknown) =>
    Array.isArray(x) &&
    x.length === 2 &&
    x.every(Number.isFinite) &&
    (x[0] as number) < (x[1] as number);
  if (!Array.isArray(b) || b.length !== 2 || !pair(b[0]) || !pair(b[1])) return 'bounds';
  if (face.surface.kind !== 'nurbs') return undefined;
  const [[u0, u1], [v0, v1]] = surfaceDomain(face.surface.surface);
  return b[0][0] < u0 || b[0][1] > u1 || b[1][0] < v0 || b[1][1] > v1
    ? 'bounds-outside-domain'
    : undefined;
}

function analyticSurfaceError(s: SsiFace['surface']): string | undefined {
  if (s.kind === 'nurbs') return undefined;
  if (typeof s.frame !== 'object' || s.frame === null) return 'frame';
  const d = frameDefect(s.frame);
  if (d !== undefined) return d;
  const pos = (x: number) => typeof x === 'number' && Number.isFinite(x) && x > 0;
  switch (s.kind) {
    case 'plane':
      return undefined;
    case 'cylinder':
    case 'sphere':
      return pos(s.radius) ? undefined : 'radius';
    case 'cone':
      return Number.isFinite(s.radius) &&
        s.radius >= 0 &&
        Math.abs(s.halfAngle) > 0 &&
        Math.abs(s.halfAngle) < Math.PI / 2
        ? undefined
        : 'cone-parameters';
    case 'torus':
      return pos(s.major) && pos(s.minor) ? undefined : 'torus-parameters';
    default:
      return 'surface-kind';
  }
}

function faceError(face: SsiFace): string | undefined {
  const s = face?.surface;
  if (typeof s !== 'object' || s === null) return 'surface';
  if (s.kind === 'nurbs') {
    if (!checkSurface(s.surface).ok) return 'nurbs-surface';
  } else {
    const err = analyticSurfaceError(s);
    if (err !== undefined) return err;
  }
  return boxError(face);
}

/**
 * Intersect two untrimmed faces (at least one NURBS) by marched SSI with cubic fitting,
 * delegated to the Rust/WASM kernel.
 */
export function intersectFaces(
  a: SsiFace,
  b: SsiFace,
  options?: SsiOptions,
): Result<SsiResult, ModelingError> {
  const ea = faceError(a);
  if (ea !== undefined) {
    return brepFail('brep-bad-argument', 'a valid face a', { surface: 'a', reason: ea });
  }
  const eb = faceError(b);
  if (eb !== undefined) {
    return brepFail('brep-bad-argument', 'a valid face b', { surface: 'b', reason: eb });
  }
  const res = unwrapBrepDomain(rustBrepSsiFaces(a, b, options));
  return res.ok ? ok(deepFreeze(res.value as SsiResult)) : res;
}
