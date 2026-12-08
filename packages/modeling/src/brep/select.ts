import { ok, type Result } from '@forgeax/engine-types';
import {
  rustBrepFaceReference,
  rustBrepSelectFace,
  rustBrepSelectFaces,
} from '@forgeax/modeling-kernel';
import type { ModelingError } from '../errors';
import { unwrapBrepDomain } from './ops';
import { brepFail, type Shape, type SurfaceKind } from './types';
import type { P3 } from './vec';

/** Every given key must match; an absent key matches all faces. */
export interface FaceQuery {
  /** Exact face label, for example `plate.top`. */
  readonly label?: string;
  /** Face labels starting with this prefix, for example `plate.`. */
  readonly labelPrefix?: string;
  readonly role?: string;
  readonly surface?: SurfaceKind;
  /** The outward normal at the face's representative point lies within `angle` radians (default 1e-3) of `dir`. */
  readonly normal?: { readonly dir: P3; readonly angle?: number };
  /** The face's representative point lies within `radius` of `point`. */
  readonly near?: { readonly point: P3; readonly radius: number };
}

function isP3Numbers(v: unknown): v is P3 {
  return Array.isArray(v) && v.length === 3 && v.every((x) => typeof x === 'number');
}

function checkNormalQuery(normal: FaceQuery['normal']): Result<never, ModelingError> | undefined {
  if (normal === undefined) return undefined;
  if (typeof normal !== 'object' || normal === null) {
    return brepFail('brep-bad-argument', 'a normal query object', { key: 'normal' });
  }
  const d = normal.dir;
  const len2 = isP3Numbers(d) ? d[0] * d[0] + d[1] * d[1] + d[2] * d[2] : Number.NaN;
  if (!(Number.isFinite(len2) && len2 > 0)) {
    return brepFail('brep-bad-argument', 'a finite nonzero normal direction', { key: 'normal' });
  }
  if (
    normal.angle !== undefined &&
    !(typeof normal.angle === 'number' && normal.angle >= 0 && normal.angle <= Math.PI)
  ) {
    return brepFail('brep-bad-argument', 'a normal angle in [0, pi]', { key: 'normal.angle' });
  }
  return undefined;
}

function checkNearQuery(near: FaceQuery['near']): Result<never, ModelingError> | undefined {
  if (near === undefined) return undefined;
  if (typeof near !== 'object' || near === null) {
    return brepFail('brep-bad-argument', 'a near query object', { key: 'near' });
  }
  if (!isP3Numbers(near.point) || !near.point.every(Number.isFinite)) {
    return brepFail('brep-bad-argument', 'a finite near point', { key: 'near.point' });
  }
  if (!(typeof near.radius === 'number' && near.radius >= 0 && Number.isFinite(near.radius))) {
    return brepFail('brep-bad-argument', 'a finite non-negative radius', { key: 'near.radius' });
  }
  return undefined;
}

function precheckQuery(query: FaceQuery): Result<never, ModelingError> | undefined {
  return checkNormalQuery(query.normal) ?? checkNearQuery(query.near);
}

/** A face's reference point and outward normal; selectors and tests use the same evaluation. */
export function faceReference(shape: Shape, f: number): { point: P3; normal: P3 } {
  const res = unwrapBrepDomain(rustBrepFaceReference(shape, f));
  if (!res.ok) throw res.error;
  return res.value;
}

/** Face indices, ascending, whose label, role, surface kind, normal and position all match `query`. */
export function selectFaces(
  shape: Shape,
  query: FaceQuery,
): Result<readonly number[], ModelingError> {
  const bad = precheckQuery(query);
  if (bad !== undefined) return bad;
  const res = unwrapBrepDomain(rustBrepSelectFaces(shape, query));
  return res.ok ? ok(Object.freeze([...res.value])) : res;
}

/** Exactly one matching face; zero or several matches is `brep-bad-argument` with the match count. */
export function selectFace(shape: Shape, query: FaceQuery): Result<number, ModelingError> {
  const bad = precheckQuery(query);
  if (bad !== undefined) return bad;
  return unwrapBrepDomain(rustBrepSelectFace(shape, query));
}
