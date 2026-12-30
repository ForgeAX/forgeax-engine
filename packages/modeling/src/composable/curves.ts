import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type CatmullRomParametrization,
  evalCatmullRomPoint,
  type HelixPath,
  type ParametricCurveOptions,
  type PathInput,
  type PathSampleOptions,
  type PathSpec,
  path,
  type SampledPath,
  sampleCatmullRomPoints,
  samplePathWithFrames,
} from '../curve';
import { atan2, cos, hypot2, sin } from '../dmath';
import { type ModelingError, modelingError } from '../errors';
import { orient2d, resolveSegments, type SegmentsOrTolerance, segmentsFor } from '../geom';
import { convexPartition, signedArea } from '../polygon2d';
import {
  type CanonicalTorusSegments,
  type Point2,
  resolveTorusSegments,
  type TorusSegmentInput,
} from '../primitives';

export {
  type CanonicalTorusSegments,
  type CatmullRomParametrization,
  evalCatmullRomPoint,
  type HelixPath,
  type ParametricCurveOptions,
  type PathInput,
  type PathSampleOptions,
  type PathSpec,
  path,
  resolveSegments,
  resolveTorusSegments,
  type SampledPath,
  type SegmentsOrTolerance,
  sampleCatmullRomPoints,
  samplePathWithFrames,
  segmentsFor,
  type TorusSegmentInput,
};

// ---- Immutable 2D stroke paths (F05) ----------------------------------------------------

export type Stroke2DCommand =
  | { readonly kind: 'moveTo'; readonly to: Point2 }
  | { readonly kind: 'lineTo'; readonly to: Point2 }
  | {
      readonly kind: 'ellipse';
      readonly cx: number;
      readonly cy: number;
      readonly rx: number;
      readonly ry: number;
      readonly startAngle: number;
      readonly endAngle: number;
      readonly clockwise: boolean;
      readonly rotation: number;
    }
  | { readonly kind: 'quadraticCurveTo'; readonly cp: Point2; readonly to: Point2 }
  | {
      readonly kind: 'bezierCurveTo';
      readonly cp1: Point2;
      readonly cp2: Point2;
      readonly to: Point2;
    }
  | { readonly kind: 'closePath' };

/** Immutable 2D vector path value holding sealed stroke segments (zero WASM). */
export interface Stroke2D {
  readonly kind: 'stroke2d';
  readonly commands: readonly Stroke2DCommand[];
  readonly current: Point2;
  readonly subpathStart: Point2;
  readonly error: ModelingError | undefined;
}

export interface StrokeSampleOptions {
  /** Chord sagitta tolerance in meters (default `1e-4`). */
  readonly tolerance?: number;
  /** Optional explicit subdivisions per curve/arc command (overrides `tolerance`). */
  readonly segments?: number;
}

const DEFAULT_STROKE_TOLERANCE = 1e-4;
const MAX_STROKE_DEPTH = 12;

function freezePt(p: Point2): Point2 {
  return Object.freeze([p[0], p[1]] as const);
}

function finitePt(name: string, x: number, y: number): ModelingError | undefined {
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    return modelingError('model-invalid-argument', `${name} coordinates must be finite`, {
      field: name,
      value: [x, y],
    });
  }
  return undefined;
}

function poisonedStroke(prev: Stroke2D, error: ModelingError): Stroke2D {
  return Object.freeze({
    kind: 'stroke2d' as const,
    commands: prev.commands,
    current: prev.current,
    subpathStart: prev.subpathStart,
    error: prev.error ?? error,
  });
}

function appendCommand(
  stroke: Stroke2D,
  cmd: Stroke2DCommand,
  current: Point2,
  subpathStart: Point2 = stroke.subpathStart,
): Stroke2D {
  if (stroke.error !== undefined) return stroke;
  return Object.freeze({
    kind: 'stroke2d' as const,
    commands: Object.freeze([...stroke.commands, Object.freeze(cmd)]),
    current,
    subpathStart,
    error: undefined,
  });
}

export function createStroke2D(start?: Point2): Stroke2D {
  if (start !== undefined) {
    const bad = finitePt('moveTo', start[0], start[1]);
    if (bad !== undefined) {
      return Object.freeze({
        kind: 'stroke2d' as const,
        commands: Object.freeze([]),
        current: freezePt([0, 0]),
        subpathStart: freezePt([0, 0]),
        error: bad,
      });
    }
    const p = freezePt(start);
    return Object.freeze({
      kind: 'stroke2d' as const,
      commands: Object.freeze([Object.freeze({ kind: 'moveTo' as const, to: p })]),
      current: p,
      subpathStart: p,
      error: undefined,
    });
  }
  const zero = freezePt([0, 0]);
  return Object.freeze({
    kind: 'stroke2d' as const,
    commands: Object.freeze([]),
    current: zero,
    subpathStart: zero,
    error: undefined,
  });
}

export function moveTo(stroke: Stroke2D, x: number, y: number): Stroke2D {
  if (stroke.error !== undefined) return stroke;
  const bad = finitePt('moveTo', x, y);
  if (bad !== undefined) return poisonedStroke(stroke, bad);
  const p = freezePt([x, y]);
  return appendCommand(stroke, { kind: 'moveTo', to: p }, p, p);
}

export function lineTo(stroke: Stroke2D, x: number, y: number): Stroke2D {
  if (stroke.error !== undefined) return stroke;
  const bad = finitePt('lineTo', x, y);
  if (bad !== undefined) return poisonedStroke(stroke, bad);
  const p = freezePt([x, y]);
  return appendCommand(stroke, { kind: 'lineTo', to: p }, p);
}

export function absellipse(
  stroke: Stroke2D,
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  startAngle: number,
  endAngle: number,
  clockwise = false,
  rotation = 0,
): Stroke2D {
  if (stroke.error !== undefined) return stroke;
  if (
    !Number.isFinite(cx) ||
    !Number.isFinite(cy) ||
    !Number.isFinite(rx) ||
    !Number.isFinite(ry) ||
    !Number.isFinite(startAngle) ||
    !Number.isFinite(endAngle) ||
    !Number.isFinite(rotation) ||
    rx <= 0 ||
    ry <= 0
  ) {
    return poisonedStroke(
      stroke,
      modelingError(
        'model-invalid-argument',
        'ellipse parameters must be finite with positive radii',
        { cx, cy, rx, ry, startAngle, endAngle, rotation },
      ),
    );
  }
  const end = evalEllipsePoint(cx, cy, rx, ry, endAngle, rotation);
  const start = evalEllipsePoint(cx, cy, rx, ry, startAngle, rotation);
  const nextSub = stroke.commands.length === 0 ? start : stroke.subpathStart;
  return appendCommand(
    stroke,
    { kind: 'ellipse', cx, cy, rx, ry, startAngle, endAngle, clockwise, rotation },
    end,
    nextSub,
  );
}

export function absarc(
  stroke: Stroke2D,
  cx: number,
  cy: number,
  radius: number,
  startAngle: number,
  endAngle: number,
  clockwise = false,
): Stroke2D {
  return absellipse(stroke, cx, cy, radius, radius, startAngle, endAngle, clockwise, 0);
}

/** Relative arc centered at `stroke.current + [dx, dy]`. */
export function arc(
  stroke: Stroke2D,
  dx: number,
  dy: number,
  radius: number,
  startAngle: number,
  endAngle: number,
  clockwise = false,
): Stroke2D {
  return absarc(
    stroke,
    stroke.current[0] + dx,
    stroke.current[1] + dy,
    radius,
    startAngle,
    endAngle,
    clockwise,
  );
}

export function quadraticCurveTo(
  stroke: Stroke2D,
  cpx: number,
  cpy: number,
  x: number,
  y: number,
): Stroke2D {
  if (stroke.error !== undefined) return stroke;
  const bad = finitePt('quadraticCurveTo.cp', cpx, cpy) ?? finitePt('quadraticCurveTo.to', x, y);
  if (bad !== undefined) return poisonedStroke(stroke, bad);
  const to = freezePt([x, y]);
  return appendCommand(stroke, { kind: 'quadraticCurveTo', cp: freezePt([cpx, cpy]), to }, to);
}

export function bezierCurveTo(
  stroke: Stroke2D,
  cp1x: number,
  cp1y: number,
  cp2x: number,
  cp2y: number,
  x: number,
  y: number,
): Stroke2D {
  if (stroke.error !== undefined) return stroke;
  const bad =
    finitePt('bezierCurveTo.cp1', cp1x, cp1y) ??
    finitePt('bezierCurveTo.cp2', cp2x, cp2y) ??
    finitePt('bezierCurveTo.to', x, y);
  if (bad !== undefined) return poisonedStroke(stroke, bad);
  const to = freezePt([x, y]);
  return appendCommand(
    stroke,
    {
      kind: 'bezierCurveTo',
      cp1: freezePt([cp1x, cp1y]),
      cp2: freezePt([cp2x, cp2y]),
      to,
    },
    to,
  );
}

export function closePath(stroke: Stroke2D): Stroke2D {
  return appendCommand(stroke, { kind: 'closePath' }, stroke.subpathStart);
}

function evalEllipsePoint(
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  angle: number,
  rotation: number,
): Point2 {
  const lx = rx * cos(angle);
  const ly = ry * sin(angle);
  if (rotation === 0) return freezePt([cx + lx, cy + ly]);
  const cr = cos(rotation);
  const sr = sin(rotation);
  return freezePt([cx + lx * cr - ly * sr, cy + lx * sr + ly * cr]);
}

function pointLineDistance2D(p: Point2, a: Point2, b: Point2): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len = hypot2(dx, dy);
  if (len <= 1e-12) return hypot2(p[0] - a[0], p[1] - a[1]);
  return Math.abs(dx * (a[1] - p[1]) - (a[0] - p[0]) * dy) / len;
}

function sampleQuadAdaptive(
  p0: Point2,
  cp: Point2,
  p2: Point2,
  tolerance: number,
  depth: number,
  out: Point2[],
): void {
  if (depth >= MAX_STROKE_DEPTH || pointLineDistance2D(cp, p0, p2) <= tolerance) {
    out.push(p2);
    return;
  }
  const m01: Point2 = [0.5 * (p0[0] + cp[0]), 0.5 * (p0[1] + cp[1])];
  const m12: Point2 = [0.5 * (cp[0] + p2[0]), 0.5 * (cp[1] + p2[1])];
  const mid: Point2 = [0.5 * (m01[0] + m12[0]), 0.5 * (m01[1] + m12[1])];
  sampleQuadAdaptive(p0, m01, mid, tolerance, depth + 1, out);
  sampleQuadAdaptive(mid, m12, p2, tolerance, depth + 1, out);
}

function sampleCubicAdaptive(
  p0: Point2,
  p1: Point2,
  p2: Point2,
  p3: Point2,
  tolerance: number,
  depth: number,
  out: Point2[],
): void {
  const d = Math.max(pointLineDistance2D(p1, p0, p3), pointLineDistance2D(p2, p0, p3));
  if (depth >= MAX_STROKE_DEPTH || d <= tolerance) {
    out.push(p3);
    return;
  }
  const m01: Point2 = [0.5 * (p0[0] + p1[0]), 0.5 * (p0[1] + p1[1])];
  const m12: Point2 = [0.5 * (p1[0] + p2[0]), 0.5 * (p1[1] + p2[1])];
  const m23: Point2 = [0.5 * (p2[0] + p3[0]), 0.5 * (p2[1] + p3[1])];
  const m012: Point2 = [0.5 * (m01[0] + m12[0]), 0.5 * (m01[1] + m12[1])];
  const m123: Point2 = [0.5 * (m12[0] + m23[0]), 0.5 * (m12[1] + m23[1])];
  const mid: Point2 = [0.5 * (m012[0] + m123[0]), 0.5 * (m012[1] + m123[1])];
  sampleCubicAdaptive(p0, m01, m012, mid, tolerance, depth + 1, out);
  sampleCubicAdaptive(mid, m123, m23, p3, tolerance, depth + 1, out);
}

export interface SampledStrokeSubpath {
  readonly points: readonly Point2[];
  readonly closed: boolean;
}

function appendEllipseCommand(
  cmd: Extract<Stroke2DCommand, { readonly kind: 'ellipse' }>,
  active: Point2[],
  tolerance: number,
  segments: number | undefined,
): void {
  let delta = cmd.endAngle - cmd.startAngle;
  const twoPi = 2 * Math.PI;
  if (cmd.clockwise && delta >= 0) delta = (delta % twoPi) - twoPi;
  else if (!cmd.clockwise && delta <= 0) delta = (delta % twoPi) + twoPi;
  const maxR = Math.max(cmd.rx, cmd.ry);
  let steps = segments;
  if (steps === undefined) {
    const effTol = Math.min(tolerance, maxR * 0.5);
    const e = effTol / maxR;
    const maxStep = atan2(Math.sqrt(e * (2 - e)), 1 - e);
    steps = Math.max(1, Math.ceil(Math.abs(delta) / maxStep));
  }
  for (let i = active.length === 0 ? 0 : 1; i <= steps; i++) {
    const a = cmd.startAngle + (delta * i) / steps;
    active.push(evalEllipsePoint(cmd.cx, cmd.cy, cmd.rx, cmd.ry, a, cmd.rotation));
  }
}

function appendQuadraticCommand(
  cmd: Extract<Stroke2DCommand, { readonly kind: 'quadraticCurveTo' }>,
  active: Point2[],
  tolerance: number,
  segments: number | undefined,
): void {
  const p0 = active.length === 0 ? freezePt([0, 0]) : (active[active.length - 1] as Point2);
  if (active.length === 0) active.push(p0);
  if (segments === undefined) {
    sampleQuadAdaptive(p0, cmd.cp, cmd.to, tolerance, 0, active);
    return;
  }
  for (let i = 1; i <= segments; i++) {
    const t = i / segments;
    const u = 1 - t;
    active.push(
      freezePt([
        u * u * p0[0] + 2 * u * t * cmd.cp[0] + t * t * cmd.to[0],
        u * u * p0[1] + 2 * u * t * cmd.cp[1] + t * t * cmd.to[1],
      ]),
    );
  }
}

function appendBezierCommand(
  cmd: Extract<Stroke2DCommand, { readonly kind: 'bezierCurveTo' }>,
  active: Point2[],
  tolerance: number,
  segments: number | undefined,
): void {
  const p0 = active.length === 0 ? freezePt([0, 0]) : (active[active.length - 1] as Point2);
  if (active.length === 0) active.push(p0);
  if (segments === undefined) {
    sampleCubicAdaptive(p0, cmd.cp1, cmd.cp2, cmd.to, tolerance, 0, active);
    return;
  }
  for (let i = 1; i <= segments; i++) {
    const t = i / segments;
    const u = 1 - t;
    active.push(
      freezePt([
        u * u * u * p0[0] +
          3 * u * u * t * cmd.cp1[0] +
          3 * u * t * t * cmd.cp2[0] +
          t * t * t * cmd.to[0],
        u * u * u * p0[1] +
          3 * u * u * t * cmd.cp1[1] +
          3 * u * t * t * cmd.cp2[1] +
          t * t * t * cmd.to[1],
      ]),
    );
  }
}

function validateStrokeSampleOptions(
  stroke: Stroke2D,
  options: StrokeSampleOptions,
): Result<number, ModelingError> {
  if (stroke.error !== undefined) return err(stroke.error);
  const tolerance = options.tolerance ?? DEFAULT_STROKE_TOLERANCE;
  if (!Number.isFinite(tolerance) || tolerance <= 0) {
    return err(
      modelingError('model-invalid-argument', 'stroke tolerance must be finite and > 0', {
        tolerance,
      }),
    );
  }
  if (
    options.segments !== undefined &&
    (!Number.isInteger(options.segments) || options.segments < 1)
  ) {
    return err(
      modelingError('model-invalid-argument', 'stroke segments must be an integer >= 1', {
        segments: options.segments,
      }),
    );
  }
  return ok(tolerance);
}

/** Sample an immutable `Stroke2D` into polylines using chord tolerance or explicit segment counts. */
export function sampleStroke2D(
  stroke: Stroke2D,
  options: StrokeSampleOptions = {},
): Result<readonly SampledStrokeSubpath[], ModelingError> {
  const tolRes = validateStrokeSampleOptions(stroke, options);
  if (!tolRes.ok) return tolRes;
  const tolerance = tolRes.value;
  const subpaths: SampledStrokeSubpath[] = [];
  let active: Point2[] = [];
  const flush = (closed: boolean): void => {
    if (active.length === 0) return;
    if (closed && active.length > 1) {
      const first = active[0] as Point2;
      const last = active[active.length - 1] as Point2;
      if (hypot2(last[0] - first[0], last[1] - first[1]) <= 1e-12) active.pop();
    }
    subpaths.push(Object.freeze({ points: Object.freeze(active.map(freezePt)), closed }));
    active = [];
  };
  for (const cmd of stroke.commands) {
    if (cmd.kind === 'moveTo') {
      flush(false);
      active.push(cmd.to);
    } else if (cmd.kind === 'lineTo') {
      if (active.length === 0) active.push(freezePt([0, 0]));
      active.push(cmd.to);
    } else if (cmd.kind === 'closePath') {
      flush(true);
    } else if (cmd.kind === 'ellipse') {
      appendEllipseCommand(cmd, active, tolerance, options.segments);
    } else if (cmd.kind === 'quadraticCurveTo') {
      appendQuadraticCommand(cmd, active, tolerance, options.segments);
    } else if (cmd.kind === 'bezierCurveTo') {
      appendBezierCommand(cmd, active, tolerance, options.segments);
    }
  }
  flush(false);
  return ok(Object.freeze(subpaths));
}

// ---- Hole-filled 2D region triangulation + long-edge subdivision (F05) ------------------

export interface StrokeRegionOptions {
  readonly holes?: readonly (readonly Point2[])[];
  /** Subdivide any triangle edge longer than `maxEdgeLength` (meters). */
  readonly maxEdgeLength?: number;
  /** UV multiplier applied to XY coordinates (default `[1, 1]`). */
  readonly uvScale?: number | readonly [number, number];
  /** Normalize UVs into `[0, 1]` bounds before applying `uvScale` (default `false`). */
  readonly normalizeUvs?: boolean;
}

export interface TriangulatedStrokeRegion {
  readonly positions: Float64Array;
  readonly indices: Uint32Array;
  readonly uvs: Float32Array;
}

function subdivideLongEdges(
  verts: number[],
  tris: number[],
  maxEdgeLength: number,
): { verts: number[]; tris: number[] } {
  const edgeMid = new Map<string, number>();
  const curVerts = verts;
  let curTris = tris;
  const maxSq = maxEdgeLength * maxEdgeLength;
  const midpoint = (a: number, b: number): number => {
    const key = a < b ? `${a}:${b}` : `${b}:${a}`;
    const cached = edgeMid.get(key);
    if (cached !== undefined) return cached;
    const ax = curVerts[a * 2] as number;
    const ay = curVerts[a * 2 + 1] as number;
    const bx = curVerts[b * 2] as number;
    const by = curVerts[b * 2 + 1] as number;
    const id = curVerts.length / 2;
    curVerts.push(0.5 * (ax + bx), 0.5 * (ay + by));
    edgeMid.set(key, id);
    return id;
  };
  for (let pass = 0; pass < 8; pass++) {
    let split = false;
    const nextTris: number[] = [];
    edgeMid.clear();
    for (let t = 0; t < curTris.length; t += 3) {
      const a = curTris[t] as number;
      const b = curTris[t + 1] as number;
      const c = curTris[t + 2] as number;
      const d2 = (u: number, v: number): number => {
        const dx = (curVerts[v * 2] as number) - (curVerts[u * 2] as number);
        const dy = (curVerts[v * 2 + 1] as number) - (curVerts[u * 2 + 1] as number);
        return dx * dx + dy * dy;
      };
      const lab = d2(a, b);
      const lbc = d2(b, c);
      const lca = d2(c, a);
      const longest = Math.max(lab, lbc, lca);
      if (longest <= maxSq) {
        nextTris.push(a, b, c);
        continue;
      }
      split = true;
      if (lab >= lbc && lab >= lca) {
        const m = midpoint(a, b);
        nextTris.push(a, m, c, m, b, c);
      } else if (lbc >= lca) {
        const m = midpoint(b, c);
        nextTris.push(a, b, m, a, m, c);
      } else {
        const m = midpoint(c, a);
        nextTris.push(a, b, m, m, b, c);
      }
    }
    curTris = nextTris;
    if (!split) break;
  }
  return { verts: curVerts, tris: curTris };
}

function validateRegionOptions(
  outerRaw: readonly Point2[],
  options: StrokeRegionOptions,
): Result<readonly [number, number], ModelingError> {
  if (outerRaw.length < 3) {
    return err(
      modelingError('model-invalid-argument', 'outer contour requires >= 3 points', {
        count: outerRaw.length,
      }),
    );
  }
  const [su, sv] =
    options.uvScale === undefined
      ? [1, 1]
      : typeof options.uvScale === 'number'
        ? [options.uvScale, options.uvScale]
        : [options.uvScale[0], options.uvScale[1]];
  if (!Number.isFinite(su) || !Number.isFinite(sv) || su <= 0 || sv <= 0) {
    return err(
      modelingError('model-invalid-argument', 'uvScale entries must be finite and > 0', {
        uvScale: options.uvScale,
      }),
    );
  }
  if (
    options.maxEdgeLength !== undefined &&
    (!Number.isFinite(options.maxEdgeLength) || options.maxEdgeLength <= 0)
  ) {
    return err(
      modelingError('model-invalid-argument', 'maxEdgeLength must be finite and > 0', {
        maxEdgeLength: options.maxEdgeLength,
      }),
    );
  }
  return ok([su, sv] as const);
}

function buildRegionPositionsAndUvs(
  verts: readonly number[],
  su: number,
  sv: number,
  normalizeUvs: boolean,
): { readonly positions: Float64Array; readonly uvs: Float32Array } {
  const vCount = verts.length / 2;
  const positions = new Float64Array(vCount * 3);
  const uvs = new Float32Array(vCount * 2);
  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < vCount; i++) {
    const x = verts[i * 2] as number;
    const y = verts[i * 2 + 1] as number;
    positions[i * 3] = x;
    positions[i * 3 + 1] = y;
    positions[i * 3 + 2] = 0;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  const spanX = normalizeUvs ? Math.max(1e-12, maxX - minX) : 1;
  const spanY = normalizeUvs ? Math.max(1e-12, maxY - minY) : 1;
  const offX = normalizeUvs ? minX : 0;
  const offY = normalizeUvs ? minY : 0;
  for (let i = 0; i < vCount; i++) {
    const x = verts[i * 2] as number;
    const y = verts[i * 2 + 1] as number;
    uvs[i * 2] = ((x - offX) / spanX) * su;
    uvs[i * 2 + 1] = ((y - offY) / spanY) * sv;
  }
  return { positions, uvs };
}

/**
 * Triangulate a 2D outer contour with optional holes using `polygon2d.ts::convexPartition`
 * (zero WASM), optionally subdividing edges longer than `maxEdgeLength`, with metric or
 * normalized UVs.
 */
export function triangulateStrokeRegion(
  outerRaw: readonly Point2[],
  options: StrokeRegionOptions = {},
): Result<TriangulatedStrokeRegion, ModelingError> {
  const valid = validateRegionOptions(outerRaw, options);
  if (!valid.ok) return valid;
  const [su, sv] = valid.value;
  const outer = signedArea(outerRaw) < 0 ? [...outerRaw].reverse() : [...outerRaw];
  const holes = (options.holes ?? []).map((h) => (signedArea(h) > 0 ? [...h].reverse() : [...h]));
  const flatPts: Point2[] = [...outer];
  const outerLoop: number[] = outer.map((_, i) => i);
  const holeLoops: number[][] = [];
  for (const h of holes) {
    const start = flatPts.length;
    for (const pt of h) flatPts.push(pt);
    holeLoops.push(h.map((_, i) => start + i));
  }
  const piecesRes = convexPartition(flatPts, outerLoop, holeLoops);
  if (!piecesRes.ok) return piecesRes;
  let verts: number[] = [];
  for (const p of flatPts) verts.push(p[0], p[1]);
  let tris: number[] = [];
  for (const poly of piecesRes.value) {
    for (let i = 1; i + 1 < poly.length; i++) {
      const a = poly[0] as number;
      const b = poly[i] as number;
      const c = poly[i + 1] as number;
      const pa = flatPts[a] as Point2;
      const pb = flatPts[b] as Point2;
      const pc = flatPts[c] as Point2;
      if (Math.abs(orient2d(pa[0], pa[1], pb[0], pb[1], pc[0], pc[1])) > 1e-12) {
        tris.push(a, b, c);
      }
    }
  }
  if (options.maxEdgeLength !== undefined) {
    const subRes = subdivideLongEdges(verts, tris, options.maxEdgeLength);
    verts = subRes.verts;
    tris = subRes.tris;
  }
  const { positions, uvs } = buildRegionPositionsAndUvs(
    verts,
    su,
    sv,
    options.normalizeUvs === true,
  );
  return ok({ positions, indices: new Uint32Array(tris), uvs });
}

// ---- Callback table samplers for zero per-vertex ABI chatter (F07) ----------------------

export interface RevolutionModulationSample {
  readonly radiusScale: number;
  readonly heightOffset: number;
}

/**
 * Sample a `modulate(theta, v)` callback into a flat row-major `Float64Array` of
 * `[radiusScale, heightOffset]` pairs matching Rust `append_revolve_modulated`.
 */
export function sampleRevolutionModulationTable(
  profileRowCount: number,
  segments: number,
  angleDeg: number,
  modulate: (thetaRad: number, vFrac: number) => RevolutionModulationSample,
): Result<Float64Array, ModelingError> {
  if (!Number.isInteger(profileRowCount) || profileRowCount < 2) {
    return err(
      modelingError('model-invalid-argument', 'profileRowCount must be an integer >= 2', {
        profileRowCount,
      }),
    );
  }
  const full = Math.abs(angleDeg - 360) < 1e-12;
  const minSeg = full ? 3 : 1;
  if (!Number.isInteger(segments) || segments < minSeg) {
    return err(
      modelingError('model-invalid-argument', `segments must be an integer >= ${minSeg}`, {
        segments,
      }),
    );
  }
  const cols = full ? segments : segments + 1;
  const angleRad = (angleDeg * Math.PI) / 180;
  const table = new Float64Array(profileRowCount * cols * 2);
  let cursor = 0;
  for (let r = 0; r < profileRowCount; r++) {
    const vFrac = r / (profileRowCount - 1);
    for (let c = 0; c < cols; c++) {
      const theta = (c * angleRad) / segments;
      const sample = modulate(theta, vFrac);
      if (
        !Number.isFinite(sample.radiusScale) ||
        sample.radiusScale < 0 ||
        !Number.isFinite(sample.heightOffset)
      ) {
        return err(
          modelingError(
            'model-invalid-argument',
            'modulate(theta, v) returned invalid radiusScale or heightOffset',
            { row: r, col: c, sample },
          ),
        );
      }
      table[cursor++] = sample.radiusScale;
      table[cursor++] = sample.heightOffset;
    }
  }
  return ok(table);
}

export interface SweepModulationCallbacks {
  readonly radiusFn?: (t: number) => number;
  readonly radiusScaleFn?: (t: number) => number;
  readonly crossSectionScale?: (t: number) => readonly [number, number];
  readonly radialModulation?: (t: number, angleRad: number, col: number) => number;
}

export interface SweepModulationTables {
  readonly stationScale?: Float64Array;
  readonly stationCrossScale?: Float64Array;
  readonly radialModulation?: Float64Array;
}

function sampleStationScaleTable(
  stationFractions: readonly number[],
  callbacks: SweepModulationCallbacks,
): Result<Float64Array | undefined, ModelingError> {
  if (callbacks.radiusFn === undefined && callbacks.radiusScaleFn === undefined) {
    return ok(undefined);
  }
  const out = new Float64Array(stationFractions.length);
  for (let i = 0; i < stationFractions.length; i++) {
    const t = stationFractions[i] as number;
    const r = callbacks.radiusFn !== undefined ? callbacks.radiusFn(t) : 1;
    const s = callbacks.radiusScaleFn !== undefined ? callbacks.radiusScaleFn(t) : 1;
    const val = r * s;
    if (!Number.isFinite(val) || val <= 0) {
      return err(
        modelingError('model-invalid-argument', 'sweep radius/scale callback must return > 0', {
          station: i,
          t,
          value: val,
        }),
      );
    }
    out[i] = val;
  }
  return ok(out);
}

function sampleCrossScaleTable(
  stationFractions: readonly number[],
  fn: SweepModulationCallbacks['crossSectionScale'],
): Result<Float64Array | undefined, ModelingError> {
  if (fn === undefined) return ok(undefined);
  const out = new Float64Array(stationFractions.length * 2);
  for (let i = 0; i < stationFractions.length; i++) {
    const t = stationFractions[i] as number;
    const [sx, sy] = fn(t);
    if (!Number.isFinite(sx) || !Number.isFinite(sy) || sx <= 0 || sy <= 0) {
      return err(
        modelingError('model-invalid-argument', 'crossSectionScale must return finite [>0, >0]', {
          station: i,
          t,
          value: [sx, sy],
        }),
      );
    }
    out[i * 2] = sx;
    out[i * 2 + 1] = sy;
  }
  return ok(out);
}

function sampleRadialModTable(
  stationFractions: readonly number[],
  profileColumns: number,
  fn: SweepModulationCallbacks['radialModulation'],
): Result<Float64Array | undefined, ModelingError> {
  if (fn === undefined) return ok(undefined);
  const out = new Float64Array(stationFractions.length * profileColumns);
  for (let i = 0; i < stationFractions.length; i++) {
    const t = stationFractions[i] as number;
    for (let j = 0; j < profileColumns; j++) {
      const theta = (2 * Math.PI * j) / profileColumns;
      const val = fn(t, theta, j);
      if (!Number.isFinite(val) || val <= 0) {
        return err(
          modelingError('model-invalid-argument', 'radialModulation must return finite > 0', {
            station: i,
            col: j,
            t,
            value: val,
          }),
        );
      }
      out[i * profileColumns + j] = val;
    }
  }
  return ok(out);
}

/**
 * Sample sweep callbacks on the TS side into flat `Float64Array` tables consumed in one batch
 * by Rust `sweep_with_spec` (zero per-vertex ABI crossings).
 */
export function sampleSweepModulationTable(
  stationFractions: readonly number[],
  profileColumns: number,
  callbacks: SweepModulationCallbacks,
): Result<SweepModulationTables, ModelingError> {
  const rows = stationFractions.length;
  if (rows < 2 || !Number.isInteger(profileColumns) || profileColumns < 3) {
    return err(
      modelingError('model-invalid-argument', 'requires >= 2 stations and >= 3 profile columns', {
        rows,
        profileColumns,
      }),
    );
  }
  const ss = sampleStationScaleTable(stationFractions, callbacks);
  if (!ss.ok) return ss;
  const sc = sampleCrossScaleTable(stationFractions, callbacks.crossSectionScale);
  if (!sc.ok) return sc;
  const rm = sampleRadialModTable(stationFractions, profileColumns, callbacks.radialModulation);
  if (!rm.ok) return rm;
  return ok({
    ...(ss.value === undefined ? {} : { stationScale: ss.value }),
    ...(sc.value === undefined ? {} : { stationCrossScale: sc.value }),
    ...(rm.value === undefined ? {} : { radialModulation: rm.value }),
  });
}
