import { encodePng } from '@forgeax/engine-image/png';
import { maxOf, minOf } from '../arrays';
import type { ColorImage, PixelMask } from './image-metrics';

/**
 * Reference sheet intake (`model.reference`): one image holding several orthographic views side
 * by side becomes one keyed image, one metric scale and the traced outlines of every view, all in
 * the kernel's view coordinates (`ORTHO_VIEWS`: `u` right, `v` up), so the points go straight into
 * a `Drawing` curve and the images into `model.compare`.
 */

export type ReferenceView = 'front' | 'back' | 'left' | 'right' | 'top' | 'bottom';

export const REFERENCE_VIEWS: readonly ReferenceView[] = [
  'front',
  'back',
  'left',
  'right',
  'top',
  'bottom',
];

export interface ReferenceOptions {
  /** The views in the sheet, left to right (default front, right, top). */
  readonly views?: readonly ReferenceView[];
  /** The subject's height (Y extent) in meters; default 1, so every length is a share of the height. */
  readonly height?: number;
  /** Outline fit tolerance in sheet pixels (default 1.5). */
  readonly tolerance?: number;
  /** RGB distance from the background (0 to 1.74) above which a pixel is subject; default from the border. */
  readonly threshold?: number;
  /** Parts smaller than this share of a panel's largest part are dropped as labels or specks (default 0.002). */
  readonly minPart?: number;
  /** Parts lying wholly inside this top share of a panel are dropped as its caption (default 0.1). */
  readonly header?: number;
  /** Explicit panel boxes `[x0, y0, x1, y1]` in sheet pixels, one per view, instead of the gutter search. */
  readonly panels?: readonly (readonly [number, number, number, number])[];
}

export type Box = readonly [number, number, number, number];

export interface ReferenceOutline {
  /** Closed loop in view coordinates (meters): counter-clockwise for a part, clockwise for a hole. */
  readonly points: readonly (readonly [number, number])[];
  /** Enclosed area in square meters. */
  readonly area: number;
  readonly hole: boolean;
}

export interface ReferenceViewReport {
  readonly view: ReferenceView;
  /** The panel searched, in sheet pixels `[x0, y0, x1, y1]`. */
  readonly panel: Box;
  /** The subject's box in sheet pixels. */
  readonly bbox: Box;
  /** Meters per sheet pixel in this view. */
  readonly scale: number;
  /** The subject's extent in this view `[along u, along v]` in meters. */
  readonly extent: readonly [number, number];
  /** Share of the bbox the subject covers. */
  readonly coverage: number;
  readonly outlines: readonly ReferenceOutline[];
  /** Loops left out because they were smaller than the tolerance allows or past the loop limit. */
  readonly outlinesOmitted: number;
  /** Parts keyed as subject and then dropped (caption letters, specks): count, pixels and the largest boxes. */
  readonly dropped: { readonly parts: number; readonly pixels: number; readonly boxes: Box[] };
  /** Rows erased as a drawn ground line or contact shadow at the foot, or as the overhang of a line drawn just above it. */
  readonly groundRows: number;
}

export type ReferenceAxis = 'x' | 'y' | 'z';

export interface ReferenceReport {
  readonly schema: 'forgeax.model.reference/1';
  readonly sheet: { readonly width: number; readonly height: number };
  readonly background: readonly [number, number, number];
  readonly threshold: number;
  readonly split: 'separators' | 'gutters' | 'given';
  /** The subject's size in meters; an axis no view shows is absent. */
  readonly size: { readonly x?: number; readonly y?: number; readonly z?: number };
  /**
   * Axes two views measure differently: each view's own length for the axis and the relative
   * spread. The `size` keeps the first view's value; decide once which view owns the axis.
   */
  readonly disagreements: {
    readonly axis: ReferenceAxis;
    readonly lengths: Record<string, number>;
    readonly spread: number;
  }[];
  readonly views: readonly ReferenceViewReport[];
}

export interface ReferenceFailure {
  readonly code: 'panels-not-found' | 'view-empty' | 'scale-unresolved';
  readonly expected: string;
  readonly detail: Record<string, number | string | number[]>;
}

export interface ReferenceResult {
  readonly report: ReferenceReport;
  /** One keyed RGBA PNG per view, cropped to the subject: alpha is the subject mask. */
  readonly images: readonly (readonly [ReferenceView, Uint8Array])[];
}

const LOOP_LIMIT = 64;
const DROPPED_BOXES = 8;
/** The two world axes a view shows along `u` and `v`. */
const VIEW_AXES: Record<ReferenceView, readonly [ReferenceAxis, ReferenceAxis]> = {
  front: ['x', 'y'],
  back: ['x', 'y'],
  left: ['z', 'y'],
  right: ['z', 'y'],
  top: ['x', 'z'],
  bottom: ['x', 'z'],
};

export function checkReferenceOptions(options: ReferenceOptions): string | undefined {
  const views = options.views ?? ['front', 'right', 'top'];
  if (views.length === 0 || new Set(views).size !== views.length)
    return 'views names each sheet panel once';
  if (views.some((v) => !REFERENCE_VIEWS.includes(v)))
    return `views are among ${REFERENCE_VIEWS.join(', ')}`;
  const positive = (value: number | undefined) =>
    value === undefined || (Number.isFinite(value) && value > 0);
  if (!positive(options.height)) return 'height is a positive length in meters';
  if (!positive(options.tolerance)) return 'tolerance is a positive pixel distance';
  if (!positive(options.threshold)) return 'threshold is a positive color distance';
  const share = (value: number | undefined) =>
    value === undefined || (Number.isFinite(value) && value >= 0 && value < 1);
  if (!share(options.minPart)) return 'minPart is a share in [0, 1)';
  if (!share(options.header)) return 'header is a share in [0, 1)';
  if (options.panels !== undefined) {
    if (options.panels.length !== views.length) return 'panels has one box per view';
    for (const box of options.panels)
      if (
        box.length !== 4 ||
        box.some((n) => !Number.isInteger(n) || n < 0) ||
        box[2] <= box[0] ||
        box[3] <= box[1]
      )
        return 'a panel is [x0, y0, x1, y1] in whole sheet pixels with x1 > x0 and y1 > y0';
  }
  return undefined;
}

function median(values: number[]): number {
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) / 2)] as number;
}

/**
 * Pixels away from the background: the most common color of a band along the sheet border (a
 * drawn frame line on the outermost pixels is outvoted), whose own spread sets the default threshold.
 */
function keySheet(image: ColorImage, given: number | undefined) {
  const { width: w, height: h, rgb } = image;
  const band = Math.max(1, Math.round(Math.min(w, h) * 0.02));
  const border: number[] = [];
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      if (x < band || y < band || x >= w - band || y >= h - band) border.push(y * w + x);
  const bin = (i: number) =>
    (Math.min(31, Math.floor((rgb[i * 3] as number) * 32)) << 10) |
    (Math.min(31, Math.floor((rgb[i * 3 + 1] as number) * 32)) << 5) |
    Math.min(31, Math.floor((rgb[i * 3 + 2] as number) * 32));
  const votes = new Uint32Array(1 << 15);
  let mode = 0;
  for (const i of border) {
    const k = bin(i);
    votes[k] = (votes[k] as number) + 1;
    if ((votes[k] as number) > (votes[mode] as number)) mode = k;
  }
  const common = border.filter((i) => bin(i) === mode);
  const bg = [0, 1, 2].map((c) => median(common.map((i) => rgb[i * 3 + c] as number))) as [
    number,
    number,
    number,
  ];
  const dist = (i: number) =>
    Math.hypot(
      (rgb[i * 3] as number) - bg[0],
      (rgb[i * 3 + 1] as number) - bg[1],
      (rgb[i * 3 + 2] as number) - bg[2],
    );
  const threshold = given ?? Math.max(0.06, 3 * median(border.map(dist)));
  const mask = new Uint8Array(w * h);
  const distance = new Float32Array(w * h);
  for (let i = 0; i < mask.length; i++) {
    distance[i] = dist(i);
    mask[i] = (distance[i] as number) > threshold ? 1 : 0;
  }
  return { mask, distance, bg, threshold };
}

interface Run {
  readonly from: number;
  /** Exclusive. */
  readonly to: number;
}

function runs(flags: ArrayLike<number | boolean>): Run[] {
  const out: Run[] = [];
  let from = -1;
  for (let i = 0; i <= flags.length; i++) {
    const on = i < flags.length && Boolean(flags[i]);
    if (on && from < 0) from = i;
    if (!on && from >= 0) {
      out.push({ from, to: i });
      from = -1;
    }
  }
  return out;
}

/** How far a rule's pixels stand above the lines beside it (RGB distance). */
const RULE_CONTRAST = 0.012;

/**
 * Erases thin rules that run the length of the sheet (a drawn frame, panel separators, a ground
 * line) and returns the erased column rules that lie inside the sheet. A line is part of a rule
 * when 80 % of its pixels stand above both lines a rule width away, so a pale separator under
 * the subject threshold counts while paper texture and a background gradient do not.
 */
function eraseRules(mask: PixelMask, distance: Float32Array, w: number, h: number): Run[] {
  const find = (count: number, length: number, at: (line: number, k: number) => number) => {
    const gap = Math.max(4, Math.ceil(count * 0.004));
    const flags = new Uint8Array(count);
    for (let line = 0; line < count; line++) {
      const before = Math.max(0, line - gap);
      const after = Math.min(count - 1, line + gap);
      let standing = 0;
      for (let k = 0; k < length; k++) {
        const beside = Math.max(
          distance[at(before, k)] as number,
          distance[at(after, k)] as number,
        );
        const self = distance[at(line, k)] as number;
        if (self - (line === before || line === after ? 0 : beside) > RULE_CONTRAST) standing++;
      }
      flags[line] = standing >= 0.8 * length ? 1 : 0;
    }
    return runs(flags);
  };
  const rowRules = find(h, w, (y, x) => y * w + x);
  const rules = find(w, h, (x, y) => y * w + x);
  for (const r of rowRules) for (let y = r.from; y < r.to; y++) mask.fill(0, y * w, (y + 1) * w);
  for (const r of rules)
    for (let x = r.from; x < r.to; x++) for (let y = 0; y < h; y++) mask[y * w + x] = 0;
  return rules.filter((r) => r.from > 0 && r.to < w);
}

/**
 * Panel columns: the sheet splits at its separator rules when there is one between each pair of
 * views, else at the widest empty gutters between subjects.
 */
function splitPanels(
  mask: PixelMask,
  w: number,
  h: number,
  count: number,
  rules: readonly Run[],
): { panels: Box[]; split: 'separators' | 'gutters' } | undefined {
  const occupancy = new Uint32Array(w);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      occupancy[x] = (occupancy[x] as number) + (mask[y * w + x] as number);
  const cuts = (list: readonly Run[]) =>
    list
      .map((r) => Math.floor((r.from + r.to) / 2))
      .sort((a, b) => a - b)
      .slice(0, count - 1);
  let at: number[];
  let split: 'separators' | 'gutters';
  if (count === 1) {
    at = [];
    split = 'gutters';
  } else if (rules.length === count - 1) {
    at = cuts(rules);
    split = 'separators';
  } else {
    const gutters = runs(Array.from(occupancy, (n) => n === 0))
      .filter((r) => r.from > 0 && r.to < w)
      .sort((a, b) => b.to - b.from - (a.to - a.from) || a.from - b.from)
      .slice(0, count - 1);
    if (gutters.length < count - 1) return undefined;
    at = cuts(gutters);
    split = 'gutters';
  }
  const edges = [0, ...at, w];
  const panels: Box[] = [];
  for (let i = 0; i < count; i++) panels.push([edges[i] as number, 0, edges[i + 1] as number, h]);
  return { panels, split };
}

interface Part {
  readonly pixels: number;
  readonly box: [number, number, number, number];
  readonly id: number;
}

/** 4-connected parts of the mask inside a box; `labels` holds each pixel's part id + 1. */
function partsIn(mask: PixelMask, w: number, box: Box, labels: Int32Array): Part[] {
  const [x0, y0, x1, y1] = box;
  const parts: Part[] = [];
  const stack: number[] = [];
  for (let y = y0; y < y1; y++)
    for (let x = x0; x < x1; x++) {
      const start = y * w + x;
      if (mask[start] === 0 || labels[start] !== 0) continue;
      const id = parts.length;
      const b: [number, number, number, number] = [x, y, x + 1, y + 1];
      let pixels = 0;
      labels[start] = id + 1;
      stack.push(start);
      while (stack.length > 0) {
        const i = stack.pop() as number;
        const px = i % w;
        const py = (i - px) / w;
        pixels++;
        if (px < b[0]) b[0] = px;
        if (py < b[1]) b[1] = py;
        if (px + 1 > b[2]) b[2] = px + 1;
        if (py + 1 > b[3]) b[3] = py + 1;
        const visit = (j: number) => {
          if (mask[j] === 0 || labels[j] !== 0) return;
          labels[j] = id + 1;
          stack.push(j);
        };
        if (px > x0) visit(i - 1);
        if (px < x1 - 1) visit(i + 1);
        if (py > y0) visit(i - w);
        if (py < y1 - 1) visit(i + w);
      }
      parts.push({ pixels, box: b, id });
    }
  return parts;
}

/**
 * A drawn ground line or contact shadow under an elevation: a band of at most a few rows at the
 * foot of the subject that spans most of its width while the rows just above it span far less
 * (wheels, feet), or span less on both sides (a sole or a hull under a line drawn past it). The
 * band is erased and the box shrunk to what remains; a subject that stands on a wide base of its
 * own keeps it, because the rows above are as wide.
 */
function trimGroundLine(
  mask: PixelMask,
  w: number,
  bbox: [number, number, number, number],
): { rows: number; pixels: number } {
  const [x0, y0, x1, y1] = bbox;
  const width = x1 - x0;
  const count = (y: number) => {
    let n = 0;
    for (let x = x0; x < x1; x++) n += mask[y * w + x] as number;
    return n;
  };
  const limit = Math.max(4, Math.round((y1 - y0) * 0.012));
  // The band may end in a few fainter rows (the line's soft lower edge): take everything from
  // its topmost wide row down.
  let top = y1;
  for (let y = y1 - 1; y >= Math.max(y0 + 1, y1 - limit); y--) if (count(y) >= 0.8 * width) top = y;
  const rows = y1 - top;
  const above = top - 3;
  if (rows === 0 || above <= y0) return { rows: 0, pixels: 0 };
  if (count(above) >= 0.5 * width) {
    // A wide subject: the band is a drawn line only if it is thin (it ends within the row limit,
    // a taller band is the subject's own base) and overhangs the rows above on both sides.
    if (count(top - 1) >= 0.8 * width) return { rows: 0, pixels: 0 };
    const span = (y: number): [number, number] => {
      let [a, b] = [x1, x0];
      for (let x = x0; x < x1; x++)
        if (mask[y * w + x] !== 0) {
          if (x < a) a = x;
          b = x + 1;
        }
      return [a, b];
    };
    const [bandLeft, bandRight] = span(top);
    const [left, right] = span(above);
    const margin = Math.max(3, 0.015 * width);
    if (left - bandLeft < margin || bandRight - right < margin) return { rows: 0, pixels: 0 };
  }
  let pixels = 0;
  for (let y = y1 - rows; y < y1; y++)
    for (let x = x0; x < x1; x++) {
      pixels += mask[y * w + x] as number;
      mask[y * w + x] = 0;
    }
  const box: [number, number, number, number] = [x1, y1, x0, y0];
  for (let y = y0; y < y1; y++)
    for (let x = x0; x < x1; x++) {
      if (mask[y * w + x] === 0) continue;
      if (x < box[0]) box[0] = x;
      if (y < box[1]) box[1] = y;
      if (x + 1 > box[2]) box[2] = x + 1;
      if (y + 1 > box[3]) box[3] = y + 1;
    }
  bbox[0] = box[0];
  bbox[1] = box[1];
  bbox[2] = box[2];
  bbox[3] = box[3];
  return { rows, pixels };
}

/**
 * A waterline or ground line drawn above the lowest point of an elevation (keels, wheels or feet
 * reach below it) and past the subject on both sides: columns at each side of the box that hold at
 * most a few pixels, all of them in the lowest tenth. A drawn line may slant by a pixel or two, so
 * it is found by column, not by row. Only the overhang is erased, since the line crosses the
 * subject, and the box is shrunk to what remains.
 */
function trimRaisedLine(
  mask: PixelMask,
  w: number,
  bbox: [number, number, number, number],
): { rows: number; pixels: number } {
  const [x0, y0, x1, y1] = bbox;
  const limit = Math.max(4, Math.round((y1 - y0) * 0.012));
  const zone = y1 - Math.round((y1 - y0) * 0.1);
  /** Pixels of a column when it holds only a thin mark inside the zone, else -1. */
  const lineOnly = (x: number): number => {
    let n = 0;
    for (let y = y0; y < y1; y++) {
      if (mask[y * w + x] === 0) continue;
      if (y < zone || ++n > limit) return -1;
    }
    return n;
  };
  let [left, right, rows] = [x0, x1, 0];
  for (; left < x1; left++) {
    const n = lineOnly(left);
    if (n < 0) break;
    rows = Math.max(rows, n);
  }
  for (; right > left; right--) {
    const n = lineOnly(right - 1);
    if (n < 0) break;
    rows = Math.max(rows, n);
  }
  const margin = Math.max(3, 0.015 * (x1 - x0));
  if (left - x0 < margin || x1 - right < margin || right <= left) return { rows: 0, pixels: 0 };
  let pixels = 0;
  for (let y = zone; y < y1; y++)
    for (let x = x0; x < x1; x++) {
      if (x >= left && x < right) continue;
      pixels += mask[y * w + x] as number;
      mask[y * w + x] = 0;
    }
  bbox[0] = left;
  bbox[2] = right;
  return { rows, pixels };
}

type Px = [number, number];

/**
 * Exact pixel-crack boundary loops of a mask inside a box. Each subject pixel contributes its
 * sides that face background, walked clockwise around a part as seen on screen and
 * counter-clockwise around a hole; the report reverses both. At a vertex where two diagonal pixels meet
 * the walk turns toward its own pixel, which keeps 4-connected parts apart.
 */
function traceLoops(mask: PixelMask, w: number, h: number, box: Box): Px[][] {
  const [x0, y0, x1, y1] = box;
  const bw = x1 - x0 + 1;
  const bh = y1 - y0 + 1;
  // Outgoing edge bits per lattice vertex: 1 = +x, 2 = +y, 4 = -x, 8 = -y.
  const out = new Uint8Array(bw * bh);
  const inside = (x: number, y: number) =>
    x >= x0 && x < x1 && y >= y0 && y < y1 && y < h && x < w && mask[y * w + x] === 1;
  for (let y = y0; y < y1; y++)
    for (let x = x0; x < x1; x++) {
      if (!inside(x, y)) continue;
      const vx = x - x0;
      const vy = y - y0;
      if (!inside(x, y - 1)) out[vy * bw + vx] = (out[vy * bw + vx] as number) | 1;
      if (!inside(x + 1, y)) out[vy * bw + vx + 1] = (out[vy * bw + vx + 1] as number) | 2;
      if (!inside(x, y + 1))
        out[(vy + 1) * bw + vx + 1] = (out[(vy + 1) * bw + vx + 1] as number) | 4;
      if (!inside(x - 1, y)) out[(vy + 1) * bw + vx] = (out[(vy + 1) * bw + vx] as number) | 8;
    }
  const DX = [1, 0, -1, 0];
  const DY = [0, 1, 0, -1];
  const loops: Px[][] = [];
  for (let start = 0; start < out.length; start++) {
    while (out[start] !== 0) {
      const loop: Px[] = [];
      let v = start;
      let dir = [0, 1, 2, 3].find((d) => ((out[start] as number) & (1 << d)) !== 0) as number;
      for (;;) {
        out[v] = (out[v] as number) & ~(1 << dir);
        const vx = v % bw;
        const vy = (v - vx) / bw;
        loop.push([vx + x0, vy + y0]);
        v = (vy + (DY[dir] as number)) * bw + vx + (DX[dir] as number);
        // Right turn (the same pixel's next side), then straight, then left.
        const next = [(dir + 1) % 4, dir, (dir + 3) % 4].find(
          (d) => ((out[v] as number) & (1 << d)) !== 0,
        );
        if (next === undefined) break;
        dir = next;
      }
      loops.push(loop);
    }
  }
  return loops;
}

function loopArea(loop: readonly Px[]): number {
  let twice = 0;
  for (let i = 0; i < loop.length; i++) {
    const a = loop[i] as Px;
    const b = loop[(i + 1) % loop.length] as Px;
    twice += a[0] * b[1] - b[0] * a[1];
  }
  return twice / 2;
}

/** Douglas-Peucker on a closed loop, anchored at its two mutually farthest-apart points. */
function simplifyLoop(loop: readonly Px[], tolerance: number): Px[] {
  const n = loop.length;
  if (n <= 4) return loop.slice();
  const far = (from: number) => {
    let best = from;
    let bestD = -1;
    const a = loop[from] as Px;
    for (let i = 0; i < n; i++) {
      const p = loop[i] as Px;
      const d = (p[0] - a[0]) ** 2 + (p[1] - a[1]) ** 2;
      if (d > bestD) {
        bestD = d;
        best = i;
      }
    }
    return best;
  };
  const a = far(0);
  const b = far(a);
  const keep = new Uint8Array(n);
  keep[a] = 1;
  keep[b] = 1;
  const stack: [number, number][] = [
    [a, b],
    [b, a],
  ];
  while (stack.length > 0) {
    const [i, j] = stack.pop() as [number, number];
    const span = (j - i + n) % n;
    if (span < 2) continue;
    const p = loop[i] as Px;
    const q = loop[j] as Px;
    const dx = q[0] - p[0];
    const dy = q[1] - p[1];
    const len = Math.hypot(dx, dy);
    let worst = -1;
    let worstD = tolerance;
    for (let s = 1; s < span; s++) {
      const k = (i + s) % n;
      const r = loop[k] as Px;
      const d =
        len === 0
          ? Math.hypot(r[0] - p[0], r[1] - p[1])
          : Math.abs(dx * (r[1] - p[1]) - dy * (r[0] - p[0])) / len;
      if (d > worstD) {
        worstD = d;
        worst = k;
      }
    }
    if (worst < 0) continue;
    keep[worst] = 1;
    stack.push([i, worst], [worst, j]);
  }
  const out: Px[] = [];
  for (let i = 0; i < n; i++) if (keep[i] === 1) out.push(loop[i] as Px);
  return out;
}

const round = (value: number, digits = 5) => Number(value.toFixed(digits));

/** Split a sheet into its views, key each subject, scale the views to one object and trace them. */
export function readReference(
  image: ColorImage,
  options: ReferenceOptions = {},
): { ok: true; value: ReferenceResult } | { ok: false; error: ReferenceFailure } {
  const views = options.views ?? (['front', 'right', 'top'] as const);
  const height = options.height ?? 1;
  const tolerance = options.tolerance ?? 1.5;
  const minPart = options.minPart ?? 0.002;
  const header = options.header ?? 0.1;
  const { width: w, height: h } = image;
  const { mask, distance, bg, threshold } = keySheet(image, options.threshold);

  const rules = eraseRules(mask, distance, w, h);
  let panels: Box[];
  let split: ReferenceReport['split'];
  if (options.panels !== undefined) {
    panels = options.panels.map(
      (b) => [Math.min(b[0], w), Math.min(b[1], h), Math.min(b[2], w), Math.min(b[3], h)] as Box,
    );
    split = 'given';
  } else {
    const found = splitPanels(mask, w, h, views.length, rules);
    if (found === undefined)
      return {
        ok: false,
        error: {
          code: 'panels-not-found',
          expected: `${views.length} views separated by rules or empty gutters`,
          detail: { views: views.length },
        },
      };
    ({ panels, split } = found);
  }

  const labels = new Int32Array(w * h);
  const kept: {
    view: ReferenceView;
    panel: Box;
    bbox: Box;
    pixels: number;
    groundRows: number;
  }[] = [];
  const droppedByView: ReferenceViewReport['dropped'][] = [];
  for (let v = 0; v < views.length; v++) {
    const panel = panels[v] as Box;
    const view = views[v] as ReferenceView;
    const parts = partsIn(mask, w, panel, labels);
    const captionEnd = panel[1] + header * (panel[3] - panel[1]);
    const body = parts.filter((p) => p.box[3] > captionEnd);
    const largest = body.reduce((m, p) => Math.max(m, p.pixels), 0);
    // A detached sliver a few rows high is the remnant of a ruled line (a frame edge that does not
    // run the whole sheet), never a part of the subject.
    const sliver = Math.max(4, Math.round((panel[3] - panel[1]) * 0.012));
    const ruled = (p: (typeof body)[number]) =>
      p.pixels < largest &&
      p.box[3] - p.box[1] <= sliver &&
      p.box[2] - p.box[0] >= 10 * (p.box[3] - p.box[1]);
    const keep = new Set(
      body.filter((p) => p.pixels >= minPart * largest && !ruled(p)).map((p) => p.id),
    );
    if (keep.size === 0)
      return {
        ok: false,
        error: {
          code: 'view-empty',
          expected: `the ${view} panel holds a subject that differs from the background`,
          detail: { view, panel: [...panel], threshold },
        },
      };
    const bbox: [number, number, number, number] = [w, h, 0, 0];
    let pixels = 0;
    const dropped = parts.filter((p) => !keep.has(p.id));
    for (const p of parts) {
      if (!keep.has(p.id)) continue;
      pixels += p.pixels;
      bbox[0] = Math.min(bbox[0], p.box[0]);
      bbox[1] = Math.min(bbox[1], p.box[1]);
      bbox[2] = Math.max(bbox[2], p.box[2]);
      bbox[3] = Math.max(bbox[3], p.box[3]);
    }
    for (let y = panel[1]; y < panel[3]; y++)
      for (let x = panel[0]; x < panel[2]; x++) {
        const i = y * w + x;
        if (mask[i] === 1 && !keep.has((labels[i] as number) - 1)) mask[i] = 0;
        labels[i] = 0;
      }
    const atFoot = trimGroundLine(mask, w, bbox);
    const groundRows = atFoot.rows > 0 || view === 'top' ? atFoot : trimRaisedLine(mask, w, bbox);
    pixels -= groundRows.pixels;
    kept.push({ view, panel, bbox, pixels, groundRows: groundRows.rows });
    droppedByView.push({
      parts: dropped.length,
      pixels: dropped.reduce((s, p) => s + p.pixels, 0),
      boxes: dropped
        .sort((a, b) => b.pixels - a.pixels)
        .slice(0, DROPPED_BOXES)
        .map((p) => [...p.box] as unknown as Box),
    });
  }

  // One object space: the height fixes every view that shows Y; a plan view takes the scale that
  // makes an axis it shares with an already scaled view agree.
  const size: { x?: number; y?: number; z?: number } = {};
  const lengths: Record<ReferenceAxis, Record<string, number>> = { x: {}, y: {}, z: {} };
  const scales = new Map<ReferenceView, number>();
  const pxExtent = (k: (typeof kept)[number]) =>
    [k.bbox[2] - k.bbox[0], k.bbox[3] - k.bbox[1]] as const;
  const settle = (k: (typeof kept)[number], scale: number) => {
    scales.set(k.view, scale);
    const axes = VIEW_AXES[k.view];
    const px = pxExtent(k);
    for (let a = 0; a < 2; a++) {
      const axis = axes[a] as ReferenceAxis;
      const length = (px[a] as number) * scale;
      lengths[axis][k.view] = round(length);
      if (size[axis] === undefined) size[axis] = round(length);
    }
  };
  for (const k of kept) if (VIEW_AXES[k.view][1] === 'y') settle(k, height / pxExtent(k)[1]);
  for (const k of kept) {
    if (scales.has(k.view)) continue;
    const px = pxExtent(k);
    const scale =
      size.x !== undefined ? size.x / px[0] : size.z !== undefined ? size.z / px[1] : undefined;
    if (scale === undefined)
      return {
        ok: false,
        error: {
          code: 'scale-unresolved',
          expected: `a view showing the height or sharing an axis with the ${k.view} view`,
          detail: { view: k.view },
        },
      };
    settle(k, scale);
  }
  const disagreements: ReferenceReport['disagreements'] = [];
  for (const axis of ['x', 'y', 'z'] as const) {
    const values = Object.values(lengths[axis]);
    if (values.length < 2) continue;
    const spread = (maxOf(values) - minOf(values)) / maxOf(values);
    if (spread > 1e-6) disagreements.push({ axis, lengths: lengths[axis], spread: round(spread) });
  }

  const reports: ReferenceViewReport[] = [];
  const images: [ReferenceView, Uint8Array][] = [];
  for (let v = 0; v < kept.length; v++) {
    const k = kept[v] as (typeof kept)[number];
    const scale = scales.get(k.view) as number;
    const [x0, y0, x1, y1] = k.bbox;
    const cx = (x0 + x1) / 2;
    const plan = VIEW_AXES[k.view][1] === 'z';
    const vOrigin = plan ? (y0 + y1) / 2 : y1;
    const raw = traceLoops(mask, w, h, k.bbox);
    const all = raw
      .map((loop) => simplifyLoop(loop, tolerance))
      .map((loop) => ({ loop, area: loopArea(loop) }))
      .filter((l) => l.loop.length >= 3 && Math.abs(l.area) >= tolerance * tolerance * 4)
      .sort((a, b) => Math.abs(b.area) - Math.abs(a.area));
    const traced = all.slice(0, LOOP_LIMIT);
    reports.push({
      view: k.view,
      panel: k.panel,
      bbox: k.bbox,
      scale: round(scale, 8),
      extent: [round((x1 - x0) * scale), round((y1 - y0) * scale)],
      coverage: round(k.pixels / ((x1 - x0) * (y1 - y0)), 4),
      outlines: traced.map(({ loop, area }) => ({
        // The trace runs clockwise around a part as seen; the report is counter-clockwise.
        points: loop
          .map((p) => [round((p[0] - cx) * scale), round((vOrigin - p[1]) * scale)] as const)
          .reverse(),
        area: round(Math.abs(area) * scale * scale, 6),
        hole: area < 0,
      })),
      outlinesOmitted: raw.length - traced.length,
      groundRows: k.groundRows,
      dropped: droppedByView[v] as ReferenceViewReport['dropped'],
    });
    const cw = x1 - x0;
    const ch = y1 - y0;
    const rgba = new Uint8Array(cw * ch * 4);
    for (let y = 0; y < ch; y++)
      for (let x = 0; x < cw; x++) {
        const s = (y + y0) * w + x + x0;
        const d = (y * cw + x) * 4;
        for (let c = 0; c < 3; c++)
          rgba[d + c] = Math.round((image.rgb[s * 3 + c] as number) * 255);
        rgba[d + 3] = mask[s] === 1 ? 255 : 0;
      }
    images.push([k.view, encodePng(cw, ch, rgba)]);
  }

  return {
    ok: true,
    value: {
      report: {
        schema: 'forgeax.model.reference/1',
        sheet: { width: w, height: h },
        background: [round(bg[0], 4), round(bg[1], 4), round(bg[2], 4)],
        threshold: round(threshold, 4),
        split,
        size,
        disagreements,
        views: reports,
      },
      images,
    },
  };
}
