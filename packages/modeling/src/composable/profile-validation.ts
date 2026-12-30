import { err, ok, type Result } from '@forgeax/engine-types';
import { hypot2, hypot3 } from '../dmath';
import { type ModelingError, type ModelingSite, modelingError } from '../errors';
import { requireSegments } from '../ops';
import type { Vec2, Vec3 } from './types';

export const GEOM_EPS = 1e-12;
export const MAX_PATH_SAMPLES = 100_000;
export const MAX_PROFILE_VERTICES = 65_536;

function detailWithSite(
  extra: Readonly<Record<string, unknown>>,
  site?: ModelingSite,
): Readonly<Record<string, unknown>> {
  return site === undefined ? extra : { site, ...extra };
}

export function isValidVec2(p: unknown): p is Vec2 {
  return (
    Array.isArray(p) &&
    p.length === 2 &&
    typeof p[0] === 'number' &&
    typeof p[1] === 'number' &&
    Number.isFinite(p[0]) &&
    Number.isFinite(p[1])
  );
}

export function isValidVec3(p: unknown): p is Vec3 {
  return (
    Array.isArray(p) &&
    p.length === 3 &&
    typeof p[0] === 'number' &&
    typeof p[1] === 'number' &&
    typeof p[2] === 'number' &&
    Number.isFinite(p[0]) &&
    Number.isFinite(p[1]) &&
    Number.isFinite(p[2])
  );
}

export function validatePositiveFinite(
  name: string,
  value: number,
  site?: ModelingSite,
): Result<number, ModelingError> {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return err(
      modelingError(
        'model-invalid-argument',
        `${name} must be finite and > 0`,
        detailWithSite({ [name]: value }, site),
      ),
    );
  }
  return ok(value);
}

export function validateNonNegativeFinite(
  name: string,
  value: number,
  site?: ModelingSite,
): Result<number, ModelingError> {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return err(
      modelingError(
        'model-invalid-argument',
        `${name} must be finite and >= 0`,
        detailWithSite({ [name]: value }, site),
      ),
    );
  }
  return ok(value);
}

export function validateCount(
  name: string,
  value: number,
  minimum: number,
  maxBudget: number,
  site?: ModelingSite,
): Result<number, ModelingError> {
  const checked = requireSegments(name, value, minimum);
  if (!checked.ok) {
    return err(
      modelingError(
        checked.error.code,
        checked.error.expected,
        detailWithSite(checked.error.detail ?? {}, site),
      ),
    );
  }
  if (value > maxBudget) {
    return err(
      modelingError(
        'model-work-budget',
        `${name} must be <= ${maxBudget}`,
        detailWithSite({ [name]: value, maxBudget }, site),
      ),
    );
  }
  return ok(value);
}

export function validateBoxSegments(
  segments: number | Vec3 | undefined,
  site?: ModelingSite,
): Result<readonly [number, number, number], ModelingError> {
  if (segments === undefined) return ok([1, 1, 1] as const);
  const raw: readonly number[] =
    typeof segments === 'number' ? [segments, segments, segments] : segments;
  if (raw.length !== 3) {
    return err(
      modelingError(
        'model-invalid-argument',
        'box segments must be a positive integer or a 3-tuple [sx, sy, sz]',
        detailWithSite({ segments }, site),
      ),
    );
  }
  const out: number[] = [];
  for (let i = 0; i < 3; i++) {
    const v = raw[i] as number;
    const checked = requireSegments(`segments[${i}]`, v, 1);
    if (!checked.ok) {
      return err(
        modelingError(
          checked.error.code,
          checked.error.expected,
          detailWithSite(checked.error.detail ?? {}, site),
        ),
      );
    }
    out.push(v);
  }
  return ok([out[0] as number, out[1] as number, out[2] as number] as const);
}

export function validateScaleFactors(
  scale: number | Vec3 | undefined,
  site?: ModelingSite,
): Result<Vec3, ModelingError> {
  if (scale === undefined) return ok([1, 1, 1] as const);
  const vec: Vec3 = typeof scale === 'number' ? [scale, scale, scale] : scale;
  if (!isValidVec3(vec)) {
    return err(
      modelingError(
        'model-invalid-argument',
        'scale must be a finite number or Vec3',
        detailWithSite({ field: 'scale', scale }, site),
      ),
    );
  }
  if (vec[0] === 0 || vec[1] === 0 || vec[2] === 0) {
    return err(
      modelingError(
        'model-invalid-argument',
        'scale factors must be non-zero (singular zero scale collapses the solid)',
        detailWithSite({ field: 'scale', scale: vec }, site),
        'pass non-zero finite scale factors on all three axes',
      ),
    );
  }
  return ok([vec[0], vec[1], vec[2]] as const);
}

export function signedArea2d(pts: readonly Vec2[]): number {
  let sum = 0;
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % n];
    if (!a || !b) continue;
    sum += a[0] * b[1] - a[1] * b[0];
  }
  return 0.5 * sum;
}

function orient2d(a: Vec2, b: Vec2, c: Vec2): number {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}

function onSegment2d(a: Vec2, b: Vec2, p: Vec2): boolean {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len = hypot2(dx, dy);
  if (Math.abs(orient2d(a, b, p)) > GEOM_EPS * Math.max(1, len)) return false;
  return (
    p[0] >= Math.min(a[0], b[0]) - GEOM_EPS &&
    p[0] <= Math.max(a[0], b[0]) + GEOM_EPS &&
    p[1] >= Math.min(a[1], b[1]) - GEOM_EPS &&
    p[1] <= Math.max(a[1], b[1]) + GEOM_EPS
  );
}

function segmentsIntersect2d(a: Vec2, b: Vec2, c: Vec2, d: Vec2): boolean {
  const o1 = orient2d(a, b, c);
  const o2 = orient2d(a, b, d);
  const o3 = orient2d(c, d, a);
  const o4 = orient2d(c, d, b);
  if ((o1 > GEOM_EPS && o2 < -GEOM_EPS) || (o1 < -GEOM_EPS && o2 > GEOM_EPS)) {
    if ((o3 > GEOM_EPS && o4 < -GEOM_EPS) || (o3 < -GEOM_EPS && o4 > GEOM_EPS)) return true;
  }
  return (
    onSegment2d(a, b, c) || onSegment2d(a, b, d) || onSegment2d(c, d, a) || onSegment2d(c, d, b)
  );
}

function pointInPolygon2d(p: Vec2, poly: readonly Vec2[]): boolean {
  let inside = false;
  const n = poly.length;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const a = poly[i];
    const b = poly[j];
    if (!a || !b) continue;
    if (onSegment2d(a, b, p)) return true;
    const crosses = a[1] > p[1] !== b[1] > p[1];
    if (crosses) {
      const ix = ((b[0] - a[0]) * (p[1] - a[1])) / (b[1] - a[1]) + a[0];
      if (p[0] < ix) inside = !inside;
    }
  }
  return inside;
}

function checkAdjacentBacktrack(
  prev: Vec2,
  cur: Vec2,
  next: Vec2,
  field: string,
): ModelingError | undefined {
  const d1x = cur[0] - prev[0];
  const d1y = cur[1] - prev[1];
  const d2x = next[0] - cur[0];
  const d2y = next[1] - cur[1];
  const l1 = hypot2(d1x, d1y);
  const l2 = hypot2(d2x, d2y);
  const cross = d1x * d2y - d1y * d2x;
  const dot = d1x * d2x + d1y * d2y;
  if (Math.abs(cross) <= GEOM_EPS * l1 * l2 && dot < 0) {
    return modelingError('model-invalid-argument', `${field} has a collinear backtracking edge`, {
      field,
    });
  }
  return undefined;
}

function checkLoopSelfIntersection(
  pts: readonly Vec2[],
  closed: boolean,
  field: string,
): ModelingError | undefined {
  const n = pts.length;
  const edgeCount = closed ? n : n - 1;
  for (let i = 0; i < edgeCount; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % n];
    if (!a || !b) continue;
    if (i + 1 < n && (closed || i + 1 < edgeCount)) {
      const next = pts[(i + 2) % n];
      if (!next) continue;
      const errBack = checkAdjacentBacktrack(a, b, next, field);
      if (errBack !== undefined) return errBack;
    }
    for (let j = i + 2; j < edgeCount; j++) {
      if (closed && i === 0 && j === n - 1) continue;
      const c = pts[j];
      const d = pts[(j + 1) % n];
      if (!c || !d) continue;
      if (segmentsIntersect2d(a, b, c, d)) {
        return modelingError('model-invalid-argument', `${field} must not self-intersect`, {
          field,
          edges: [i, j],
        });
      }
    }
  }
  return undefined;
}

function dist2d(a: Vec2, b: Vec2): number {
  return hypot2(b[0] - a[0], b[1] - a[1]);
}

function freezeLoop2d(raw: readonly Vec2[]): Vec2[] {
  return raw.map((p) => Object.freeze([p[0], p[1]] as const));
}

export function cloneAndValidateLoop2d(
  raw: readonly Vec2[],
  closed: boolean,
  field: string,
): Result<readonly Vec2[], ModelingError> {
  if (raw.length > MAX_PROFILE_VERTICES) {
    return err(
      modelingError('model-work-budget', `${field} vertex count exceeds ${MAX_PROFILE_VERTICES}`, {
        field,
        count: raw.length,
      }),
    );
  }
  if (raw.some((p) => !isValidVec2(p))) {
    return err(
      modelingError('model-invalid-argument', `${field} requires finite 2D points`, {
        field,
        count: raw.length,
      }),
    );
  }
  const pts = freezeLoop2d(raw);
  if (closed) {
    while (pts.length > 1) {
      const first = pts[0];
      const last = pts[pts.length - 1];
      if (!first || !last || dist2d(first, last) > GEOM_EPS) break;
      pts.pop();
    }
  }
  const minPts = closed ? 3 : 2;
  if (pts.length < minPts) {
    return err(
      modelingError(
        'model-invalid-argument',
        closed
          ? `${field} requires >= 3 distinct finite 2D points`
          : `${field} requires >= 2 distinct finite 2D points`,
        { field, count: pts.length },
      ),
    );
  }
  const segCount = closed ? pts.length : pts.length - 1;
  for (let i = 0; i < segCount; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    if (a && b && dist2d(a, b) <= GEOM_EPS) {
      return err(
        modelingError('model-degenerate', `${field} has a zero-length or duplicate edge`, {
          field,
          edgeIndex: i,
        }),
      );
    }
  }
  const selfErr = checkLoopSelfIntersection(pts, closed, field);
  if (selfErr !== undefined) return err(selfErr);
  if (closed && Math.abs(signedArea2d(pts)) <= GEOM_EPS) {
    return err(modelingError('model-degenerate', `${field} must have non-zero area`, { field }));
  }
  return ok(Object.freeze(pts));
}

function loopsEdgesIntersect2d(a: readonly Vec2[], b: readonly Vec2[]): boolean {
  for (let i = 0; i < a.length; i++) {
    const a0 = a[i];
    const a1 = a[(i + 1) % a.length];
    if (!a0 || !a1) continue;
    for (let j = 0; j < b.length; j++) {
      const b0 = b[j];
      const b1 = b[(j + 1) % b.length];
      if (b0 && b1 && segmentsIntersect2d(a0, a1, b0, b1)) return true;
    }
  }
  return false;
}

export function normalizeWinding2d(pts: readonly Vec2[], wantCcw: boolean): readonly Vec2[] {
  const area = signedArea2d(pts);
  if ((wantCcw && area < 0) || (!wantCcw && area > 0)) {
    return Object.freeze([...pts].reverse());
  }
  return pts;
}

export function cloneAndValidateHoles2d(
  outer: readonly Vec2[],
  rawHoles: readonly (readonly Vec2[])[],
): Result<readonly (readonly Vec2[])[], ModelingError> {
  const normalized: (readonly Vec2[])[] = [];
  for (let hi = 0; hi < rawHoles.length; hi++) {
    const raw = rawHoles[hi];
    if (!Array.isArray(raw)) {
      return err(
        modelingError('model-invalid-argument', `holes[${hi}] must be a 2D point array`, {
          field: 'holes',
          holeIndex: hi,
        }),
      );
    }
    const holeRes = cloneAndValidateLoop2d(raw, true, `holes[${hi}]`);
    if (!holeRes.ok) return holeRes;
    const hole = normalizeWinding2d(holeRes.value, false);
    if (hole.some((p) => !pointInPolygon2d(p, outer))) {
      return err(
        modelingError('model-invalid-argument', `holes[${hi}] must lie inside the outer contour`, {
          field: 'holes',
          holeIndex: hi,
        }),
      );
    }
    if (loopsEdgesIntersect2d(outer, hole)) {
      return err(
        modelingError('model-invalid-argument', `holes[${hi}] must not touch or cross outer edge`, {
          field: 'holes',
          holeIndex: hi,
        }),
      );
    }
    for (let pj = 0; pj < normalized.length; pj++) {
      const prev = normalized[pj];
      const holeFirst = hole[0];
      const prevFirst = prev?.[0];
      if (!prev || !holeFirst || !prevFirst) continue;
      if (
        loopsEdgesIntersect2d(prev, hole) ||
        pointInPolygon2d(holeFirst, prev) ||
        pointInPolygon2d(prevFirst, hole)
      ) {
        return err(
          modelingError('model-invalid-argument', `holes[${hi}] overlaps holes[${pj}]`, {
            field: 'holes',
            holeIndex: hi,
            otherHoleIndex: pj,
          }),
        );
      }
    }
    normalized.push(hole);
  }
  return ok(Object.freeze(normalized));
}

function dist3d(a: Vec3, b: Vec3): number {
  return hypot3(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
}

export function cloneAndValidatePath3d(
  raw: readonly Vec3[],
  closed: boolean,
): Result<readonly Vec3[], ModelingError> {
  if (raw.length > MAX_PROFILE_VERTICES) {
    return err(
      modelingError('model-work-budget', `path point count exceeds ${MAX_PROFILE_VERTICES}`, {
        field: 'points',
        count: raw.length,
      }),
    );
  }
  if (raw.some((p) => !isValidVec3(p))) {
    return err(
      modelingError('model-invalid-argument', 'path requires finite 3D points', {
        field: 'points',
        count: raw.length,
      }),
    );
  }
  const pts: Vec3[] = raw.map((p) => Object.freeze([p[0], p[1], p[2]] as const));
  if (closed) {
    while (pts.length > 1) {
      const first = pts[0];
      const last = pts[pts.length - 1];
      if (!first || !last || dist3d(first, last) > GEOM_EPS) break;
      pts.pop();
    }
  }
  const minPts = closed ? 3 : 2;
  if (pts.length < minPts) {
    return err(
      modelingError(
        'model-invalid-argument',
        closed
          ? 'closed path requires >= 3 distinct finite 3D points'
          : 'path requires >= 2 distinct finite 3D points',
        { field: 'points', count: pts.length },
      ),
    );
  }
  const segCount = closed ? pts.length : pts.length - 1;
  for (let i = 0; i < segCount; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    if (a && b && dist3d(a, b) <= GEOM_EPS) {
      return err(
        modelingError('model-degenerate', 'path has a zero-length or duplicate segment', {
          field: 'points',
          segmentIndex: i,
        }),
      );
    }
  }
  return ok(Object.freeze(pts));
}
