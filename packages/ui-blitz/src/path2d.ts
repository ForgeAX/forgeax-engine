// Standard HTML5 Path2D implementation with full SVG path data parsing and 2D transform support.
// Replays canonical path commands into `NativeCanvas2DHandle` (or any compatible CanvasPath target).

export interface NativeDOMMatrix2D {
  readonly a: number;
  readonly b: number;
  readonly c: number;
  readonly d: number;
  readonly e: number;
  readonly f: number;
  readonly m11: number;
  readonly m12: number;
  readonly m21: number;
  readonly m22: number;
  readonly m41: number;
  readonly m42: number;
  readonly is2D: true;
  readonly isIdentity: boolean;
}

export interface Path2DTarget {
  save(): void;
  restore(): void;
  transform(a: number, b: number, c: number, d: number, e: number, f: number): void;
  closePath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  quadraticCurveTo(cpx: number, cpy: number, x: number, y: number): void;
  bezierCurveTo(cp1x: number, cp1y: number, cp2x: number, cp2y: number, x: number, y: number): void;
  rect(x: number, y: number, w: number, h: number): void;
  roundRect(x: number, y: number, w: number, h: number, radius: number): void;
  arc(cx: number, cy: number, radius: number, start: number, end: number, ccw: boolean): void;
  ellipse(
    cx: number,
    cy: number,
    rx: number,
    ry: number,
    rotation: number,
    start: number,
    end: number,
    ccw: boolean,
  ): void;
  arcTo(x1: number, y1: number, x2: number, y2: number, radius: number): void;
}

type PathOp =
  | { readonly k: 'close' }
  | { readonly k: 'move'; readonly x: number; readonly y: number }
  | { readonly k: 'line'; readonly x: number; readonly y: number }
  | {
      readonly k: 'quad';
      readonly cpx: number;
      readonly cpy: number;
      readonly x: number;
      readonly y: number;
    }
  | {
      readonly k: 'bezier';
      readonly cp1x: number;
      readonly cp1y: number;
      readonly cp2x: number;
      readonly cp2y: number;
      readonly x: number;
      readonly y: number;
    }
  | {
      readonly k: 'rect';
      readonly x: number;
      readonly y: number;
      readonly w: number;
      readonly h: number;
    }
  | {
      readonly k: 'roundRect';
      readonly x: number;
      readonly y: number;
      readonly w: number;
      readonly h: number;
      readonly r: number;
    }
  | {
      readonly k: 'arc';
      readonly cx: number;
      readonly cy: number;
      readonly r: number;
      readonly start: number;
      readonly end: number;
      readonly ccw: boolean;
    }
  | {
      readonly k: 'ellipse';
      readonly cx: number;
      readonly cy: number;
      readonly rx: number;
      readonly ry: number;
      readonly rot: number;
      readonly start: number;
      readonly end: number;
      readonly ccw: boolean;
    }
  | {
      readonly k: 'arcTo';
      readonly x1: number;
      readonly y1: number;
      readonly x2: number;
      readonly y2: number;
      readonly r: number;
    }
  | {
      readonly k: 'sub';
      readonly ops: readonly PathOp[];
      readonly matrix: readonly [number, number, number, number, number, number] | null;
    };

export function createNativeDOMMatrix2D(
  a: number,
  b: number,
  c: number,
  d: number,
  e: number,
  f: number,
): NativeDOMMatrix2D {
  return {
    a,
    b,
    c,
    d,
    e,
    f,
    m11: a,
    m12: b,
    m21: c,
    m22: d,
    m41: e,
    m42: f,
    is2D: true,
    isIdentity: a === 1 && b === 0 && c === 0 && d === 1 && e === 0 && f === 0,
  };
}

function pickMatrixEntry(
  primary: number | undefined,
  fallback: number | undefined,
  identity: number,
): number {
  return primary ?? fallback ?? identity;
}

function isIdentityMatrix2D(m: readonly [number, number, number, number, number, number]): boolean {
  return m[0] === 1 && m[1] === 0 && m[2] === 0 && m[3] === 1 && m[4] === 0 && m[5] === 0;
}

function readMatrix2D(
  transform?: DOMMatrix2DInit,
): readonly [number, number, number, number, number, number] | null {
  if (!transform || typeof transform !== 'object') return null;
  const m: readonly [number, number, number, number, number, number] = [
    pickMatrixEntry(transform.a, transform.m11, 1),
    pickMatrixEntry(transform.b, transform.m12, 0),
    pickMatrixEntry(transform.c, transform.m21, 0),
    pickMatrixEntry(transform.d, transform.m22, 1),
    pickMatrixEntry(transform.e, transform.m41, 0),
    pickMatrixEntry(transform.f, transform.m42, 0),
  ];
  if (!m.every(Number.isFinite) || isIdentityMatrix2D(m)) return null;
  return m;
}

function normalizeCornerRadius(
  radii: number | DOMPointInit | Iterable<number | DOMPointInit> | undefined,
): number {
  if (radii === undefined) return 0;
  if (typeof radii === 'number') return Number.isFinite(radii) ? Math.max(0, radii) : 0;
  if (typeof radii === 'object' && radii !== null && Symbol.iterator in radii) {
    for (const item of radii as Iterable<number | DOMPointInit>) {
      return normalizeCornerRadius(item);
    }
    return 0;
  }
  const pt = radii as DOMPointInit;
  const rx = Number(pt.x ?? 0);
  return Number.isFinite(rx) ? Math.max(0, rx) : 0;
}

// ---- SVG path data (`d`) parser (W3C SVG 1.1 / 2.0) ----

interface SvgCursor {
  readonly src: string;
  idx: number;
  cx: number;
  cy: number;
  sx: number;
  sy: number;
  lastCmd: string;
  lastCtrlX: number;
  lastCtrlY: number;
}

function skipSvgSep(c: SvgCursor): void {
  const s = c.src;
  while (c.idx < s.length) {
    const ch = s.charCodeAt(c.idx);
    if (ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 44) {
      c.idx++;
    } else {
      break;
    }
  }
}

function isSvgCommandChar(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function scanDigits(s: string, start: number): number {
  let i = start;
  while (i < s.length && isAsciiDigit(s.charCodeAt(i))) i++;
  return i;
}

function scanSvgExponent(s: string, i: number): number {
  const ch = s[i];
  if (ch !== 'e' && ch !== 'E') return i;
  let j = i + 1;
  if (s[j] === '+' || s[j] === '-') j++;
  const end = scanDigits(s, j);
  return end > j ? end : i;
}

function readSvgNumber(c: SvgCursor): number | null {
  skipSvgSep(c);
  const s = c.src;
  const start = c.idx;
  if (start >= s.length) return null;
  let i = start;
  if (s[i] === '+' || s[i] === '-') i++;
  const intEnd = scanDigits(s, i);
  let hasDigit = intEnd > i;
  i = intEnd;
  if (s[i] === '.') {
    const fracStart = i + 1;
    const fracEnd = scanDigits(s, fracStart);
    hasDigit = hasDigit || fracEnd > fracStart;
    i = fracEnd;
  }
  if (!hasDigit) return null;
  i = scanSvgExponent(s, i);
  const n = Number(s.slice(start, i));
  if (!Number.isFinite(n)) return null;
  c.idx = i;
  return n;
}

function readSvgFlag(c: SvgCursor): number | null {
  skipSvgSep(c);
  if (c.idx >= c.src.length) return null;
  const ch = c.src[c.idx];
  if (ch === '0' || ch === '1') {
    c.idx++;
    return ch === '1' ? 1 : 0;
  }
  return null;
}

function hasMoreSvgParams(c: SvgCursor): boolean {
  skipSvgSep(c);
  if (c.idx >= c.src.length) return false;
  return !isSvgCommandChar(c.src.charCodeAt(c.idx));
}

function vecAngle(ux: number, uy: number, vx: number, vy: number): number {
  const dot = ux * vx + uy * vy;
  const mag = Math.hypot(ux, uy) * Math.hypot(vx, vy);
  if (mag === 0) return 0;
  const ratio = Math.max(-1, Math.min(1, dot / mag));
  const ang = Math.acos(ratio);
  return ux * vy - uy * vx < 0 ? -ang : ang;
}

/** Converts an SVG elliptical arc segment into a Canvas2D `ellipse` or `lineTo` operation. */
function appendSvgArc(
  ops: PathOp[],
  x1: number,
  y1: number,
  rxIn: number,
  ryIn: number,
  xAxisRotDeg: number,
  largeArcFlag: number,
  sweepFlag: number,
  x2: number,
  y2: number,
): void {
  if (x1 === x2 && y1 === y2) return;
  let rx = Math.abs(rxIn);
  let ry = Math.abs(ryIn);
  if (rx < 1e-9 || ry < 1e-9) {
    ops.push({ k: 'line', x: x2, y: y2 });
    return;
  }
  const phi = (xAxisRotDeg * Math.PI) / 180;
  const cosPhi = Math.cos(phi);
  const sinPhi = Math.sin(phi);
  const dx2 = (x1 - x2) * 0.5;
  const dy2 = (y1 - y2) * 0.5;
  const x1p = cosPhi * dx2 + sinPhi * dy2;
  const y1p = -sinPhi * dx2 + cosPhi * dy2;

  const lambda = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
  if (lambda > 1) {
    const scale = Math.sqrt(lambda);
    rx *= scale;
    ry *= scale;
  }
  const rx2 = rx * rx;
  const ry2 = ry * ry;
  const x1p2 = x1p * x1p;
  const y1p2 = y1p * y1p;
  const denom = rx2 * y1p2 + ry2 * x1p2;
  const num = Math.max(0, rx2 * ry2 - denom);
  const coef = (largeArcFlag === sweepFlag ? -1 : 1) * Math.sqrt(denom > 0 ? num / denom : 0);
  const cxp = (coef * rx * y1p) / ry;
  const cyp = (-coef * ry * x1p) / rx;

  const cx = cosPhi * cxp - sinPhi * cyp + (x1 + x2) * 0.5;
  const cy = sinPhi * cxp + cosPhi * cyp + (y1 + y2) * 0.5;
  const startAngle = vecAngle(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry);
  let deltaAngle = vecAngle(
    (x1p - cxp) / rx,
    (y1p - cyp) / ry,
    (-x1p - cxp) / rx,
    (-y1p - cyp) / ry,
  );
  if (sweepFlag === 0 && deltaAngle > 0) deltaAngle -= Math.PI * 2;
  else if (sweepFlag === 1 && deltaAngle < 0) deltaAngle += Math.PI * 2;

  ops.push({
    k: 'ellipse',
    cx,
    cy,
    rx,
    ry,
    rot: phi,
    start: startAngle,
    end: startAngle + deltaAngle,
    ccw: sweepFlag === 0,
  });
}

function parseSvgMoveOrLine(c: SvgCursor, cmd: string, ops: PathOp[]): void {
  const rel = cmd === 'm' || cmd === 'l';
  let first = cmd === 'M' || cmd === 'm';
  while (hasMoreSvgParams(c)) {
    const nx = readSvgNumber(c);
    const ny = readSvgNumber(c);
    if (nx === null || ny === null) break;
    const x = rel ? c.cx + nx : nx;
    const y = rel ? c.cy + ny : ny;
    if (first) {
      ops.push({ k: 'move', x, y });
      c.sx = x;
      c.sy = y;
      first = false;
    } else {
      ops.push({ k: 'line', x, y });
    }
    c.cx = x;
    c.cy = y;
    c.lastCtrlX = x;
    c.lastCtrlY = y;
  }
}

function parseSvgHV(c: SvgCursor, cmd: string, ops: PathOp[]): void {
  const horiz = cmd === 'H' || cmd === 'h';
  const rel = cmd === 'h' || cmd === 'v';
  while (hasMoreSvgParams(c)) {
    const v = readSvgNumber(c);
    if (v === null) break;
    if (horiz) {
      c.cx = rel ? c.cx + v : v;
    } else {
      c.cy = rel ? c.cy + v : v;
    }
    ops.push({ k: 'line', x: c.cx, y: c.cy });
    c.lastCtrlX = c.cx;
    c.lastCtrlY = c.cy;
  }
}

function readSvgPair(c: SvgCursor, rel: boolean): readonly [number, number] | null {
  const x = readSvgNumber(c);
  const y = readSvgNumber(c);
  if (x === null || y === null) return null;
  return [rel ? c.cx + x : x, rel ? c.cy + y : y];
}

function resolveCubicFirstControl(
  c: SvgCursor,
  rel: boolean,
  smooth: boolean,
): readonly [number, number] | null {
  if (!smooth) return readSvgPair(c, rel);
  const upper = c.lastCmd.toUpperCase();
  if (upper === 'C' || upper === 'S') {
    return [2 * c.cx - c.lastCtrlX, 2 * c.cy - c.lastCtrlY];
  }
  return [c.cx, c.cy];
}

function parseSvgCubic(c: SvgCursor, cmd: string, ops: PathOp[]): void {
  const rel = cmd === 'c' || cmd === 's';
  const smooth = cmd === 'S' || cmd === 's';
  while (hasMoreSvgParams(c)) {
    const cp1 = resolveCubicFirstControl(c, rel, smooth);
    if (cp1 === null) break;
    const cp2 = readSvgPair(c, rel);
    const end = readSvgPair(c, rel);
    if (cp2 === null || end === null) break;
    ops.push({
      k: 'bezier',
      cp1x: cp1[0],
      cp1y: cp1[1],
      cp2x: cp2[0],
      cp2y: cp2[1],
      x: end[0],
      y: end[1],
    });
    c.lastCtrlX = cp2[0];
    c.lastCtrlY = cp2[1];
    c.cx = end[0];
    c.cy = end[1];
    c.lastCmd = cmd;
  }
}

function parseSvgQuadratic(c: SvgCursor, cmd: string, ops: PathOp[]): void {
  const rel = cmd === 'q' || cmd === 't';
  const smooth = cmd === 'T' || cmd === 't';
  while (hasMoreSvgParams(c)) {
    let cpx: number;
    let cpy: number;
    if (smooth) {
      const prevQuad =
        c.lastCmd === 'Q' || c.lastCmd === 'q' || c.lastCmd === 'T' || c.lastCmd === 't';
      cpx = prevQuad ? 2 * c.cx - c.lastCtrlX : c.cx;
      cpy = prevQuad ? 2 * c.cy - c.lastCtrlY : c.cy;
    } else {
      const x1 = readSvgNumber(c);
      const y1 = readSvgNumber(c);
      if (x1 === null || y1 === null) break;
      cpx = rel ? c.cx + x1 : x1;
      cpy = rel ? c.cy + y1 : y1;
    }
    const x = readSvgNumber(c);
    const y = readSvgNumber(c);
    if (x === null || y === null) break;
    const ex = rel ? c.cx + x : x;
    const ey = rel ? c.cy + y : y;
    ops.push({ k: 'quad', cpx, cpy, x: ex, y: ey });
    c.lastCtrlX = cpx;
    c.lastCtrlY = cpy;
    c.cx = ex;
    c.cy = ey;
    c.lastCmd = cmd;
  }
}

function parseSvgArcCmd(c: SvgCursor, cmd: string, ops: PathOp[]): void {
  const rel = cmd === 'a';
  while (hasMoreSvgParams(c)) {
    const rx = readSvgNumber(c);
    const ry = readSvgNumber(c);
    const rot = readSvgNumber(c);
    const largeArc = readSvgFlag(c);
    const sweep = readSvgFlag(c);
    const x = readSvgNumber(c);
    const y = readSvgNumber(c);
    if (
      rx === null ||
      ry === null ||
      rot === null ||
      largeArc === null ||
      sweep === null ||
      x === null ||
      y === null
    ) {
      break;
    }
    const ex = rel ? c.cx + x : x;
    const ey = rel ? c.cy + y : y;
    appendSvgArc(ops, c.cx, c.cy, rx, ry, rot, largeArc, sweep, ex, ey);
    c.cx = ex;
    c.cy = ey;
    c.lastCtrlX = ex;
    c.lastCtrlY = ey;
  }
}

function dispatchSvgCommand(c: SvgCursor, cmd: string, ops: PathOp[]): void {
  switch (cmd.toUpperCase()) {
    case 'M':
    case 'L':
      parseSvgMoveOrLine(c, cmd, ops);
      return;
    case 'H':
    case 'V':
      parseSvgHV(c, cmd, ops);
      return;
    case 'C':
    case 'S':
      parseSvgCubic(c, cmd, ops);
      return;
    case 'Q':
    case 'T':
      parseSvgQuadratic(c, cmd, ops);
      return;
    case 'A':
      parseSvgArcCmd(c, cmd, ops);
      return;
    case 'Z':
      ops.push({ k: 'close' });
      c.cx = c.sx;
      c.cy = c.sy;
      c.lastCtrlX = c.cx;
      c.lastCtrlY = c.cy;
      return;
  }
}

function parseSvgPathData(d: string, ops: PathOp[]): void {
  const c: SvgCursor = {
    src: d,
    idx: 0,
    cx: 0,
    cy: 0,
    sx: 0,
    sy: 0,
    lastCmd: '',
    lastCtrlX: 0,
    lastCtrlY: 0,
  };
  while (c.idx < d.length) {
    skipSvgSep(c);
    if (c.idx >= d.length) break;
    const code = d.charCodeAt(c.idx);
    if (!isSvgCommandChar(code)) break;
    const cmd = d[c.idx] ?? '';
    c.idx++;
    dispatchSvgCommand(c, cmd, ops);
    c.lastCmd = cmd;
  }
}

function replayOps(ops: readonly PathOp[], target: Path2DTarget): void {
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    if (!op) continue;
    switch (op.k) {
      case 'close':
        target.closePath();
        break;
      case 'move':
        target.moveTo(op.x, op.y);
        break;
      case 'line':
        target.lineTo(op.x, op.y);
        break;
      case 'quad':
        target.quadraticCurveTo(op.cpx, op.cpy, op.x, op.y);
        break;
      case 'bezier':
        target.bezierCurveTo(op.cp1x, op.cp1y, op.cp2x, op.cp2y, op.x, op.y);
        break;
      case 'rect':
        target.rect(op.x, op.y, op.w, op.h);
        break;
      case 'roundRect':
        target.roundRect(op.x, op.y, op.w, op.h, op.r);
        break;
      case 'arc':
        target.arc(op.cx, op.cy, op.r, op.start, op.end, op.ccw);
        break;
      case 'ellipse':
        target.ellipse(op.cx, op.cy, op.rx, op.ry, op.rot, op.start, op.end, op.ccw);
        break;
      case 'arcTo':
        target.arcTo(op.x1, op.y1, op.x2, op.y2, op.r);
        break;
      case 'sub':
        if (op.matrix) {
          target.save();
          target.transform(
            op.matrix[0],
            op.matrix[1],
            op.matrix[2],
            op.matrix[3],
            op.matrix[4],
            op.matrix[5],
          );
          replayOps(op.ops, target);
          target.restore();
        } else {
          replayOps(op.ops, target);
        }
        break;
    }
  }
}

export class NativePath2D {
  private readonly ops: PathOp[] = [];

  constructor(path?: NativePath2D | string) {
    if (path instanceof NativePath2D) {
      for (const op of path.ops) this.ops.push(op);
    } else if (typeof path === 'string') {
      parseSvgPathData(path, this.ops);
    }
  }

  addPath(path: NativePath2D, transform?: DOMMatrix2DInit): void {
    if (!(path instanceof NativePath2D)) return;
    const copy = path.ops.slice();
    const matrix = readMatrix2D(transform);
    if (matrix === null) {
      for (const op of copy) this.ops.push(op);
    } else {
      this.ops.push({ k: 'sub', ops: copy, matrix });
    }
  }

  closePath(): void {
    this.ops.push({ k: 'close' });
  }

  moveTo(x: number, y: number): void {
    this.ops.push({ k: 'move', x: Number(x), y: Number(y) });
  }

  lineTo(x: number, y: number): void {
    this.ops.push({ k: 'line', x: Number(x), y: Number(y) });
  }

  quadraticCurveTo(cpx: number, cpy: number, x: number, y: number): void {
    this.ops.push({
      k: 'quad',
      cpx: Number(cpx),
      cpy: Number(cpy),
      x: Number(x),
      y: Number(y),
    });
  }

  bezierCurveTo(
    cp1x: number,
    cp1y: number,
    cp2x: number,
    cp2y: number,
    x: number,
    y: number,
  ): void {
    this.ops.push({
      k: 'bezier',
      cp1x: Number(cp1x),
      cp1y: Number(cp1y),
      cp2x: Number(cp2x),
      cp2y: Number(cp2y),
      x: Number(x),
      y: Number(y),
    });
  }

  rect(x: number, y: number, w: number, h: number): void {
    this.ops.push({ k: 'rect', x: Number(x), y: Number(y), w: Number(w), h: Number(h) });
  }

  roundRect(
    x: number,
    y: number,
    w: number,
    h: number,
    radii?: number | DOMPointInit | Iterable<number | DOMPointInit>,
  ): void {
    this.ops.push({
      k: 'roundRect',
      x: Number(x),
      y: Number(y),
      w: Number(w),
      h: Number(h),
      r: normalizeCornerRadius(radii),
    });
  }

  arc(
    cx: number,
    cy: number,
    radius: number,
    startAngle: number,
    endAngle: number,
    counterclockwise = false,
  ): void {
    this.ops.push({
      k: 'arc',
      cx: Number(cx),
      cy: Number(cy),
      r: Number(radius),
      start: Number(startAngle),
      end: Number(endAngle),
      ccw: Boolean(counterclockwise),
    });
  }

  ellipse(
    cx: number,
    cy: number,
    rx: number,
    ry: number,
    rotation: number,
    startAngle: number,
    endAngle: number,
    counterclockwise = false,
  ): void {
    this.ops.push({
      k: 'ellipse',
      cx: Number(cx),
      cy: Number(cy),
      rx: Number(rx),
      ry: Number(ry),
      rot: Number(rotation),
      start: Number(startAngle),
      end: Number(endAngle),
      ccw: Boolean(counterclockwise),
    });
  }

  arcTo(x1: number, y1: number, x2: number, y2: number, radius: number): void {
    this.ops.push({
      k: 'arcTo',
      x1: Number(x1),
      y1: Number(y1),
      x2: Number(x2),
      y2: Number(y2),
      r: Number(radius),
    });
  }

  replayInto(target: Path2DTarget): void {
    replayOps(this.ops, target);
  }
}

/**
 * Installs `NativePath2D` as `globalThis.Path2D` when running in a native (non-browser)
 * runtime where `Path2D` is not already provided by the host. Never overrides browser globals.
 */
export function ensureGlobalPath2D(): typeof NativePath2D {
  const g = globalThis as { Path2D?: unknown };
  if (typeof g.Path2D === 'undefined') {
    Object.defineProperty(g, 'Path2D', {
      value: NativePath2D,
      configurable: true,
      writable: true,
    });
  }
  return NativePath2D;
}
