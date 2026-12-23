// @forgeax/engine-geometry - Lightweight fluent 2D contour builder.
//
// Produces clean, deduplicated Vec2Point[] arrays directly usable with
// createExtrusionGeometry, createProfileSweepGeometry, and @forgeax/engine/modeling.

import type { Vec2Point } from './procedural';

type Shape2DCommand =
  | { readonly kind: 'move'; readonly x: number; readonly y: number }
  | { readonly kind: 'line'; readonly x: number; readonly y: number }
  | {
      readonly kind: 'arc';
      readonly cx: number;
      readonly cy: number;
      readonly radius: number;
      readonly startAngle: number;
      readonly endAngle: number;
      readonly clockwise: boolean;
    }
  | {
      readonly kind: 'quadratic';
      readonly cpx: number;
      readonly cpy: number;
      readonly x: number;
      readonly y: number;
    }
  | {
      readonly kind: 'bezier';
      readonly cp1x: number;
      readonly cp1y: number;
      readonly cp2x: number;
      readonly cp2y: number;
      readonly x: number;
      readonly y: number;
    }
  | { readonly kind: 'close' };

const TWO_PI = Math.PI * 2;
const POINT_EPS = 1e-6;

interface SampleCursor {
  curX: number;
  curY: number;
  firstX: number;
  firstY: number;
  started: boolean;
}

function near(a: Vec2Point, b: Vec2Point): boolean {
  return Math.hypot(a.x - b.x, a.y - b.y) <= POINT_EPS;
}

function pushUnique(points: Vec2Point[], x: number, y: number): void {
  const next: Vec2Point = { x, y };
  const last = points[points.length - 1];
  if (last === undefined || !near(last, next)) {
    points.push(next);
  }
}

function sampleArcCommand(
  cmd: Extract<Shape2DCommand, { kind: 'arc' }>,
  divisions: number,
  points: Vec2Point[],
  cursor: SampleCursor,
): void {
  let delta = cmd.endAngle - cmd.startAngle;
  const samePoints = Math.abs(delta) < Number.EPSILON;
  while (delta < 0) delta += TWO_PI;
  while (delta > TWO_PI) delta -= TWO_PI;
  if (delta < Number.EPSILON) delta = samePoints ? 0 : TWO_PI;
  if (cmd.clockwise && !samePoints) {
    delta = delta === TWO_PI ? -TWO_PI : delta - TWO_PI;
  }
  for (let i = 0; i <= divisions; i++) {
    const angle = cmd.startAngle + (i / divisions) * delta;
    const px = cmd.cx + cmd.radius * Math.cos(angle);
    const py = cmd.cy + cmd.radius * Math.sin(angle);
    if (!cursor.started && i === 0) {
      cursor.firstX = px;
      cursor.firstY = py;
      cursor.started = true;
    }
    pushUnique(points, px, py);
    cursor.curX = px;
    cursor.curY = py;
  }
}

function sampleQuadraticCommand(
  cmd: Extract<Shape2DCommand, { kind: 'quadratic' }>,
  divisions: number,
  points: Vec2Point[],
  cursor: SampleCursor,
): void {
  if (!cursor.started) {
    cursor.firstX = cursor.curX;
    cursor.firstY = cursor.curY;
    cursor.started = true;
    pushUnique(points, cursor.curX, cursor.curY);
  }
  const x0 = cursor.curX;
  const y0 = cursor.curY;
  for (let i = 1; i <= divisions; i++) {
    const t = i / divisions;
    const mt = 1 - t;
    const px = mt * mt * x0 + 2 * mt * t * cmd.cpx + t * t * cmd.x;
    const py = mt * mt * y0 + 2 * mt * t * cmd.cpy + t * t * cmd.y;
    pushUnique(points, px, py);
  }
  cursor.curX = cmd.x;
  cursor.curY = cmd.y;
}

function sampleBezierCommand(
  cmd: Extract<Shape2DCommand, { kind: 'bezier' }>,
  divisions: number,
  points: Vec2Point[],
  cursor: SampleCursor,
): void {
  if (!cursor.started) {
    cursor.firstX = cursor.curX;
    cursor.firstY = cursor.curY;
    cursor.started = true;
    pushUnique(points, cursor.curX, cursor.curY);
  }
  const x0 = cursor.curX;
  const y0 = cursor.curY;
  for (let i = 1; i <= divisions; i++) {
    const t = i / divisions;
    const mt = 1 - t;
    const mt2 = mt * mt;
    const t2 = t * t;
    const px = mt2 * mt * x0 + 3 * mt2 * t * cmd.cp1x + 3 * mt * t2 * cmd.cp2x + t2 * t * cmd.x;
    const py = mt2 * mt * y0 + 3 * mt2 * t * cmd.cp1y + 3 * mt * t2 * cmd.cp2y + t2 * t * cmd.y;
    pushUnique(points, px, py);
  }
  cursor.curX = cmd.x;
  cursor.curY = cmd.y;
}

/**
 * Lightweight fluent 2D contour builder aligned with Three.js Shape/Path.
 * Call `getPoints(curveSegments?)` to sample a deduplicated `Vec2Point[]`
 * contour ready for `createExtrusionGeometry` or `createProfileSweepGeometry`.
 */
export class Shape2D {
  private readonly commands: Shape2DCommand[] = [];
  private currentX = 0;
  private currentY = 0;
  private startX = 0;
  private startY = 0;
  private hasPoint = false;

  constructor(points?: readonly Vec2Point[]) {
    if (points !== undefined && points.length > 0) {
      const first = points[0] as Vec2Point;
      this.moveTo(first.x, first.y);
      for (let i = 1; i < points.length; i++) {
        const p = points[i] as Vec2Point;
        this.lineTo(p.x, p.y);
      }
    }
  }

  /** Move the current point to `(x, y)` without emitting a segment. */
  moveTo(x: number, y: number): this {
    this.commands.push({ kind: 'move', x, y });
    this.currentX = x;
    this.currentY = y;
    if (!this.hasPoint) {
      this.startX = x;
      this.startY = y;
      this.hasPoint = true;
    }
    return this;
  }

  /** Draw a straight line segment from the current point to `(x, y)`. */
  lineTo(x: number, y: number): this {
    if (!this.hasPoint) {
      return this.moveTo(x, y);
    }
    this.commands.push({ kind: 'line', x, y });
    this.currentX = x;
    this.currentY = y;
    return this;
  }

  /**
   * Append a circular arc centered at absolute coordinates `(x, y)`.
   * Angles are in radians; `clockwise` defaults to `false` (counter-clockwise).
   */
  absarc(
    x: number,
    y: number,
    radius: number,
    startAngle: number,
    endAngle: number,
    clockwise = false,
  ): this {
    const startPx = x + radius * Math.cos(startAngle);
    const startPy = y + radius * Math.sin(startAngle);
    if (!this.hasPoint) {
      this.startX = startPx;
      this.startY = startPy;
      this.hasPoint = true;
    }
    this.commands.push({
      kind: 'arc',
      cx: x,
      cy: y,
      radius,
      startAngle,
      endAngle,
      clockwise,
    });
    this.currentX = x + radius * Math.cos(endAngle);
    this.currentY = y + radius * Math.sin(endAngle);
    return this;
  }

  /**
   * Append a circular arc centered at `(currentX + dx, currentY + dy)`.
   * Angles are in radians; `clockwise` defaults to `false` (counter-clockwise).
   */
  arc(
    dx: number,
    dy: number,
    radius: number,
    startAngle: number,
    endAngle: number,
    clockwise = false,
  ): this {
    return this.absarc(
      this.currentX + dx,
      this.currentY + dy,
      radius,
      startAngle,
      endAngle,
      clockwise,
    );
  }

  /** Append a quadratic Bezier curve from the current point via `(cpx, cpy)` to `(x, y)`. */
  quadraticCurveTo(cpx: number, cpy: number, x: number, y: number): this {
    if (!this.hasPoint) {
      this.startX = 0;
      this.startY = 0;
      this.hasPoint = true;
    }
    this.commands.push({ kind: 'quadratic', cpx, cpy, x, y });
    this.currentX = x;
    this.currentY = y;
    return this;
  }

  /** Append a cubic Bezier curve from the current point via `(cp1x, cp1y)` and `(cp2x, cp2y)` to `(x, y)`. */
  bezierCurveTo(
    cp1x: number,
    cp1y: number,
    cp2x: number,
    cp2y: number,
    x: number,
    y: number,
  ): this {
    if (!this.hasPoint) {
      this.startX = 0;
      this.startY = 0;
      this.hasPoint = true;
    }
    this.commands.push({ kind: 'bezier', cp1x, cp1y, cp2x, cp2y, x, y });
    this.currentX = x;
    this.currentY = y;
    return this;
  }

  /** Close the contour back to its initial point. */
  closePath(): this {
    if (this.hasPoint) {
      this.commands.push({ kind: 'close' });
      this.currentX = this.startX;
      this.currentY = this.startY;
    }
    return this;
  }

  /**
   * Sample the contour into a deduplicated `Vec2Point[]` array suitable for
   * `createExtrusionGeometry` and `createProfileSweepGeometry`.
   *
   * @param curveSegments subdivisions per curved segment (default `12`)
   */
  getPoints(curveSegments = 12): Vec2Point[] {
    const divisions = Math.max(1, Math.round(Number.isFinite(curveSegments) ? curveSegments : 12));
    const points: Vec2Point[] = [];
    const cursor: SampleCursor = { curX: 0, curY: 0, firstX: 0, firstY: 0, started: false };

    for (const cmd of this.commands) {
      if (cmd.kind === 'move') {
        cursor.curX = cmd.x;
        cursor.curY = cmd.y;
        if (!cursor.started) {
          cursor.firstX = cursor.curX;
          cursor.firstY = cursor.curY;
          cursor.started = true;
        }
        pushUnique(points, cursor.curX, cursor.curY);
      } else if (cmd.kind === 'line') {
        cursor.curX = cmd.x;
        cursor.curY = cmd.y;
        pushUnique(points, cursor.curX, cursor.curY);
      } else if (cmd.kind === 'arc') {
        sampleArcCommand(cmd, divisions, points, cursor);
      } else if (cmd.kind === 'quadratic') {
        sampleQuadraticCommand(cmd, divisions, points, cursor);
      } else if (cmd.kind === 'bezier') {
        sampleBezierCommand(cmd, divisions, points, cursor);
      } else if (cmd.kind === 'close') {
        cursor.curX = cursor.firstX;
        cursor.curY = cursor.firstY;
      }
    }

    // Drop a closing vertex that duplicates the opening vertex within epsilon
    // so closed contours pass directly into polygon extrusion without zero-length edges.
    while (
      points.length > 1 &&
      near(points[0] as Vec2Point, points[points.length - 1] as Vec2Point)
    ) {
      points.pop();
    }

    return points;
  }

  /**
   * Sample the contour as `[x, y]` tuples directly usable with
   * `@forgeax/engine/modeling`'s `extrudePolygon`.
   */
  getTuples(curveSegments = 12): [number, number][] {
    return this.getPoints(curveSegments).map((p): [number, number] => [p.x, p.y]);
  }
}

/** Create a fluent 2D contour builder (`Shape2D`). */
export function createShape2D(points?: readonly Vec2Point[]): Shape2D {
  return new Shape2D(points);
}
