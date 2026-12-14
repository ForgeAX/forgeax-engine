import { err, ok, type Result } from '@forgeax/engine-types';
import { atan2, cos, sin } from '../dmath';
import { invalidArgument, type ModelingError } from '../errors';
import type { DesignedContact } from '../interference';
import { type Model, model } from '../model';
import type { Point2 } from '../primitives';
import { sel } from '../selectors';
import {
  arc2d,
  checkRanges,
  degrees,
  finishPart,
  inRange,
  type Range,
  type RecipeNaming,
  type RecipePart,
  revolveCircle,
  vertexRadius,
} from './common';

/** ISO 286 clearance fits, hole basis: locating, sliding, precision running, loose running. */
export type FitClass = 'H7/h6' | 'H7/g6' | 'H8/f7' | 'H11/c11';

export const FIT_CLASSES: readonly FitClass[] = ['H7/h6', 'H7/g6', 'H8/f7', 'H11/c11'];

/** One ISO 286 fit at a nominal size, in meters: diameters as [min, max], clearance diametral. */
export interface IsoFit {
  readonly fit: FitClass;
  readonly nominal: number;
  readonly hole: readonly [number, number];
  readonly shaft: readonly [number, number];
  readonly clearance: readonly [number, number];
  /** Diameters at the middle of each tolerance band, and their clearance. */
  readonly holeMid: number;
  readonly shaftMid: number;
  readonly clearanceMid: number;
}

// Nominal size steps (upper bound, mm), standard tolerance grades IT6/IT7/IT8/IT11 and the
// shaft fundamental deviations c/f/g (es, micrometres) of ISO 286-1/-2 up to 180 mm.
const STEPS = [3, 6, 10, 18, 30, 40, 50, 65, 80, 100, 120, 140, 160, 180] as const;
const IT6 = [6, 8, 9, 11, 13, 16, 16, 19, 19, 22, 22, 25, 25, 25] as const;
const IT7 = [10, 12, 15, 18, 21, 25, 25, 30, 30, 35, 35, 40, 40, 40] as const;
const IT8 = [14, 18, 22, 27, 33, 39, 39, 46, 46, 54, 54, 63, 63, 63] as const;
const IT11 = [60, 75, 90, 110, 130, 160, 160, 190, 190, 220, 220, 250, 250, 250] as const;
const C = [-60, -70, -80, -95, -110, -120, -130, -140, -150, -170, -180, -200, -210, -230] as const;
const F = [-6, -10, -13, -16, -20, -25, -25, -30, -30, -36, -36, -43, -43, -43] as const;
const G = [-2, -4, -5, -6, -7, -9, -9, -10, -10, -12, -12, -14, -14, -14] as const;

/** The ISO 286 limits of `fit` at nominal diameter `d` (meters, 1 mm to 180 mm). */
export function isoFit(d: number, fit: FitClass): Result<IsoFit, ModelingError> {
  const mm = d * 1000;
  if (!Number.isFinite(mm) || mm < 1 || mm > 180) {
    return invalidArgument('a nominal diameter within the ISO 286 table, 0.001 to 0.18 m', { d });
  }
  if (!FIT_CLASSES.includes(fit)) {
    return invalidArgument(`a fit class ${FIT_CLASSES.join(' | ')}`, {
      fit,
    });
  }
  const step = STEPS.findIndex((upper) => mm <= upper);
  const at = (row: readonly number[]) => (row[step] as number) / 1e6;
  const [holeGrade, shaftGrade, es] =
    fit === 'H7/h6'
      ? [at(IT7), at(IT6), 0]
      : fit === 'H7/g6'
        ? [at(IT7), at(IT6), at(G)]
        : fit === 'H8/f7'
          ? [at(IT8), at(IT7), at(F)]
          : [at(IT11), at(IT11), at(C)];
  const hole = [d, d + holeGrade] as const;
  const shaft = [d + es - shaftGrade, d + es] as const;
  const holeMid = (hole[0] + hole[1]) / 2;
  const shaftMid = (shaft[0] + shaft[1]) / 2;
  return ok({
    fit,
    nominal: d,
    hole,
    shaft,
    clearance: [hole[0] - shaft[1], hole[1] - shaft[0]],
    holeMid,
    shaftMid,
    clearanceMid: holeMid - shaftMid,
  });
}

/** Lug proportions (USAF stress manual §9): edge distance and plate thickness. */
export interface LugShape {
  /** Edge distance from the hole centre to the rounded end, as a ratio e/D (default 1.5, at least 1.5). */
  readonly e?: number;
  /** Plate thickness (meters, default d). */
  readonly thickness?: number;
  /** From the pin axis to the plate's square end (meters, default e D + 2 d). */
  readonly length?: number;
}

export interface PinJointOptions extends RecipeNaming {
  /** Nominal pin diameter (meters, 3 mm to 180 mm). */
  readonly d: number;
  /** ISO 286 fit of the pin in every bore (default `'H11/c11'`, loose running). */
  readonly fit?: FitClass;
  /** `double`: a lug in a two-cheek clevis (default); `single`: a lug beside one cheek. */
  readonly shear?: 'double' | 'single';
  readonly lug?: LugShape;
  /** Clevis cheek thickness (meters, default 0.5 d). */
  readonly wall?: number;
  /** Axial gap on each side of the lug (meters, default the larger of 0.2 mm and 0.02 d). */
  readonly gap?: number;
  /** `ring`: a washer and a DIN 471-style retaining ring in a groove (default); `none`: the bare pin end. */
  readonly retainer?: 'ring' | 'none';
  /** Segments around the pin and bores (default the fewest, at least 32, that keep the fit at any rotation). */
  readonly segments?: number;
}

export const PIN_JOINT_RANGES = {
  d: [0.003, 0.18],
  e: [1.5, 4],
  thicknessDiameters: [0.25, 2],
  wallDiameters: [0.25, 1.5],
  gapDiameters: [0, 0.5],
  segments: [12, 512],
} as const satisfies Record<string, Range>;

/**
 * The fewest segments (a multiple of 4, at least `min`) for which a pin of flat radius `r`
 * turned against its bore loses at most half the radial gap `g`: its vertices stand
 * `r (1 / cos(pi / n) - 1)` beyond its flats.
 */
export function fitSegments(r: number, g: number, min = 32): number {
  let n = Math.max(4, Math.ceil(min / 4) * 4);
  while (n < 4096 && r * (1 / cos(Math.PI / n) - 1) > g / 2) n += 4;
  return n;
}

/**
 * A plate across the +Y pin axis with a bore at the origin, from y = y0 to y0 + t:
 * its rounded end (radius `r`) faces -X when `toward` is +1 (the body runs to +X) and +X
 * when it is -1.
 */
function eyePlate(
  m: Model,
  label: string,
  r: number,
  reach: number,
  toward: 1 | -1,
  bore: number,
  n: number,
  y0: number,
  t: number,
): void {
  const steps = Math.max(8, n / 2);
  const points: Point2[] =
    toward === 1
      ? [[reach, -r], [reach, r], ...arc2d(r, Math.PI / 2, (3 * Math.PI) / 2, steps)]
      : [...arc2d(r, -Math.PI / 2, Math.PI / 2, steps), [-reach, r], [-reach, -r]];
  // Built apart, so plates sharing a label (two clevis cheeks) move independently.
  const plate = model();
  plate.extrudePolygon({ points, holes: [revolveCircle(bore, n)], depth: t, label });
  plate.rotate(sel.all(), 'x', -90);
  m.append(plate.snapshot(), { translate: [0, y0, 0] });
}

interface JointShape {
  readonly name: string;
  readonly d: number;
  readonly fit: IsoFit;
  readonly n: number;
  readonly r: number;
  readonly t2: number;
  readonly t1: number;
  readonly gap: number;
  readonly length: number;
  readonly double: boolean;
}

/** Turn of the lug about the pin before its square corners reach the clevis bridge (degrees). */
function swing(length: number, r: number, bridge: number): number {
  const f = (a: number) => length * cos(a) - r * sin(a) + bridge;
  let lo = 0;
  let hi = Math.PI;
  if (f(hi) >= 0) return 180;
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    if (f(mid) >= 0) lo = mid;
    else hi = mid;
  }
  return degrees(lo);
}

/** Cheeks plus a bridge behind the lug, joined into one closed clevis. */
function clevisBody(s: JointShape, label: string): Result<Uint8Array, ModelingError> {
  const { r, t1, t2, gap, n, d } = s;
  const bore = vertexRadius(s.fit.holeMid / 2, n);
  const rotGap = Math.max(0.25 * d, 0.002);
  const b = Math.max(t1, 0.5 * d);
  const back = r + rotGap + b;
  const inner = t2 / 2 + gap;
  const c = model();
  eyePlate(c, label, r, back, -1, bore, n, -inner - t1, t1);
  if (s.double) eyePlate(c, label, r, back, -1, bore, n, inner, t1);
  const yTop = s.double ? inner + 0.9 * t1 : t2 / 2;
  const yBottom = -inner - 0.9 * t1;
  c.box({
    size: [0.9 * b, yTop - yBottom, 1.8 * r],
    center: [-(r + rotGap) - 0.45 * b, (yTop + yBottom) / 2, 0],
    label: `${label}-bridge`,
  });
  c.union(sel.createdBy(`${label}-bridge`), { label });
  if (c.poisoned !== undefined) return err(c.poisoned);
  return ok(c.snapshot());
}

function shapeOf(name: string, options: PinJointOptions): Result<JointShape, ModelingError> {
  const d = options.d;
  const e = options.lug?.e ?? 1.5;
  const checked = checkRanges([['d', d, PIN_JOINT_RANGES.d]]);
  if (!checked.ok) return checked;
  if (typeof e !== 'number' || !Number.isFinite(e) || e < 1.5) {
    return invalidArgument(
      'a lug edge distance e/D of at least 1.5',
      { e },
      'below e/D = 1.5 shear-out and hoop tension govern the lug (USAF stress manual §9); raise lug.e to 1.5 or more, or use a larger lug',
    );
  }
  const fit = isoFit(d, options.fit ?? 'H11/c11');
  if (!fit.ok) return fit;
  const t2 = options.lug?.thickness ?? d;
  const t1 = options.wall ?? 0.5 * d;
  const gap = options.gap ?? Math.max(0.0002, 0.02 * d);
  const r = e * d;
  const length = options.lug?.length ?? r + 2 * d;
  const radial = fit.value.clearanceMid / 2;
  const least = fitSegments(fit.value.shaftMid / 2, radial);
  const n = options.segments ?? least;
  const ranges = checkRanges([
    ['lug.e', e, PIN_JOINT_RANGES.e],
    ['lug.thickness', t2, [0.25 * d, 2 * d]],
    ['lug.length', length, [r + 0.5 * d, r + 20 * d]],
    ['wall', t1, [0.25 * d, 1.5 * d]],
    ['gap', gap, [0, 0.5 * d]],
  ]);
  if (!ranges.ok) return ranges;
  if (!Number.isInteger(n) || n % 4 !== 0 || n < least || n > PIN_JOINT_RANGES.segments[1]) {
    return invalidArgument(
      `segments is a multiple of 4 within [${least}, ${PIN_JOINT_RANGES.segments[1]}]`,
      { segments: n, least },
      `fewer than ${least} segments let the faceted pin reach past half the ${(radial * 1e6).toFixed(0)} um radial gap when it turns; use a looser fit or more segments`,
    );
  }
  return ok({
    name,
    d,
    fit: fit.value,
    n,
    r,
    t2,
    t1,
    gap,
    length,
    double: (options.shear ?? 'double') === 'double',
  });
}

/**
 * Every pair of `labels` as a fit: the recipe's spacing is its design. Pairs in `bands`
 * (keyed `a/b` in label order) carry the distance band they must keep.
 */
function fitsAmong(
  labels: readonly string[],
  bands: ReadonlyMap<string, readonly [number, number]> = new Map(),
): DesignedContact[] {
  const out: DesignedContact[] = [];
  for (let i = 0; i < labels.length; i++) {
    for (let j = i + 1; j < labels.length; j++) {
      const parts: [string, string] = [labels[i] as string, labels[j] as string];
      const gap = bands.get(parts.join('/'));
      out.push({ parts, kind: 'fit', ...(gap === undefined ? {} : { gap }) });
    }
  }
  return out;
}

/**
 * Pin joint about the +Y axis through the origin: a lug (`<name>-lug`, body along +X) in a
 * clevis (`<name>-clevis`, body along -X; one cheek for `shear: 'single'`), a headed pin
 * (`<name>-pin`, slot `chrome`) and, with the ring retainer, a washer (`<name>-washer`) and a
 * DIN 471-style ring (`<name>-ring`) in a groove of the pin. Every bore takes the ISO 286 hole
 * and the pin the shaft at the middle of their bands, measured across flats, so pin and bore
 * flats stand exactly `radialGap` apart; the segment count keeps the pin inside its bores at
 * any turn. Nothing penetrates: the head, washer and ring sit flush on their faces, the lug
 * clears each cheek by `gap` and the clevis bridge by a quarter diameter. `contacts` declares
 * every pair of the joint's parts a `fit`; bind each label as a rig part of the same name (the
 * lug on the moving joint). Anchors: `axis`, `axisTop`, `axisBottom`, `clevisBase`, `lugEnd`;
 * dimensions include `hole`, `shaft`, `clearance` (diametral, mid band), `radialGap`, `e`,
 * `swing` (degrees the lug turns before its corners reach the bridge) and `segments`.
 */
export function pinJoint(options: PinJointOptions): Result<RecipePart, ModelingError> {
  const name = options.name ?? 'pin-joint';
  const shape = shapeOf(name, options);
  if (!shape.ok) return shape;
  const s = shape.value;
  const { d, n, r, t1, t2, gap, fit } = s;
  const labels = {
    clevis: `${name}-clevis`,
    lug: `${name}-lug`,
    pin: `${name}-pin`,
    washer: `${name}-washer`,
    ring: `${name}-ring`,
  };
  const ring = (options.retainer ?? 'ring') === 'ring';
  if (
    options.retainer !== undefined &&
    options.retainer !== 'ring' &&
    options.retainer !== 'none'
  ) {
    return invalidArgument("retainer 'ring' | 'none'", {
      retainer: options.retainer,
    });
  }
  const bore = vertexRadius(fit.holeMid / 2, n);
  const pinR = vertexRadius(fit.shaftMid / 2, n);
  const m = model();
  eyePlate(m, labels.lug, r, s.length, 1, bore, n, -t2 / 2, t2);
  const clevis = clevisBody(s, labels.clevis);
  if (!clevis.ok) return clevis;
  m.append(clevis.value);
  const top = s.double ? t2 / 2 + gap + t1 : t2 / 2;
  const bottom = -(t2 / 2 + gap + t1);
  const head = 0.3 * d;
  const headR = vertexRadius(0.8 * d, n);
  const chamfer = 0.05 * d;
  const washerH = 0.15 * d;
  const groove = 0.065 * d;
  const ringT = 0.06 * d;
  const grooveR = vertexRadius((0.95 * fit.shaftMid) / 2, n);
  const seat = ring ? bottom - washerH : bottom;
  const tail = seat - (ring ? groove : 0) - 0.15 * d;
  const pinProfile: Point2[] = [
    [0, tail],
    [pinR - chamfer, tail],
    [pinR, tail + chamfer],
    ...(ring
      ? ([
          [pinR, seat - groove],
          [grooveR, seat - groove],
          [grooveR, seat],
          [pinR, seat],
        ] as Point2[])
      : []),
    [pinR, top],
    [headR, top],
    [headR, top + head - chamfer],
    [headR - chamfer, top + head],
    [0, top + head],
  ];
  m.revolve({ points: pinProfile, segments: n, label: labels.pin });
  if (ring) {
    const ringIn = vertexRadius((0.95 * fit.shaftMid) / 2 + fit.clearanceMid / 2, n);
    const ringOut = vertexRadius(fit.shaftMid / 2 + 0.1 * d, n);
    const washerOut = vertexRadius(0.9 * d, n);
    const annulus = (inner: number, outer: number, y0: number, y1: number): Point2[] => [
      [inner, y0],
      [outer, y0],
      [outer, y1],
      [inner, y1],
      [inner, y0],
    ];
    m.revolve({
      points: annulus(bore, washerOut, seat, bottom),
      segments: n,
      label: labels.washer,
    });
    m.revolve({
      points: annulus(ringIn, ringOut, seat - ringT, seat),
      segments: n,
      label: labels.ring,
    });
  }
  m.assign(sel.all(), 'steel');
  m.assign(sel.createdBy(labels.pin), 'chrome');
  if (m.poisoned !== undefined) return err(m.poisoned);
  const rotGap = Math.max(0.25 * d, 0.002);
  const back = r + rotGap + Math.max(t1, 0.5 * d);
  const parts = ring
    ? [labels.clevis, labels.lug, labels.pin, labels.washer, labels.ring]
    : [labels.clevis, labels.lug, labels.pin];
  const finished = finishPart(
    m,
    name,
    {
      axis: [0, 0, 0],
      axisTop: [0, top + head, 0],
      axisBottom: [0, tail, 0],
      clevisBase: [-back, 0, 0],
      lugEnd: [s.length, 0, 0],
    },
    {
      d,
      hole: fit.holeMid,
      shaft: fit.shaftMid,
      clearance: fit.clearanceMid,
      radialGap: fit.clearanceMid / 2,
      e: r / d,
      edge: r,
      lugThickness: t2,
      wall: t1,
      gap,
      swing: swing(s.length, r, r + rotGap),
      segments: n,
    },
  );
  if (!finished.ok) return finished;
  // Bands: bores take the ISO 286 radial clearance band; the head (double shear: on the
  // clevis, single: on the lug), washer and ring sit flush; the lug clears each cheek by gap.
  const radial = [fit.clearance[0] / 2, fit.clearance[1] / 2] as const;
  const flush = [0, 0] as const;
  const upTo = [0, fit.clearance[1] / 2] as const;
  const join = (x: string, y: string) => `${x}/${y}`;
  const bands = new Map<string, readonly [number, number]>([
    [join(labels.clevis, labels.lug), [gap / 2, 2 * gap]],
    [join(labels.clevis, labels.pin), s.double ? upTo : radial],
    [join(labels.lug, labels.pin), s.double ? radial : upTo],
  ]);
  if (ring) {
    bands.set(join(labels.clevis, labels.washer), flush);
    bands.set(join(labels.pin, labels.washer), radial);
    bands.set(join(labels.pin, labels.ring), flush);
    bands.set(join(labels.washer, labels.ring), flush);
  }
  return ok({ ...finished.value, contacts: fitsAmong(parts, bands) });
}

export interface LugOptions extends RecipeNaming, LugShape {
  /** Nominal pin diameter (meters). */
  readonly d: number;
  /** ISO 286 fit of the bore (default `'H11/c11'`). */
  readonly fit?: FitClass;
  readonly segments?: number;
}

/**
 * A single lug across the +Y pin axis (`<name>`, slot `steel`): plate `thickness` thick,
 * centred on y = 0, rounded at the bore end (edge distance `e` D, at least 1.5 D) with its body
 * along +X, the bore at the ISO 286 hole mid size. Anchors `axis`, `end`; dimensions `hole`,
 * `shaft` (the pin it fits), `radialGap`, `edge`, `thickness`, `segments`.
 */
export function lug(options: LugOptions): Result<RecipePart, ModelingError> {
  const name = options.name ?? 'lug';
  const shape = shapeOf(name, {
    d: options.d,
    ...(options.fit === undefined ? {} : { fit: options.fit }),
    ...(options.segments === undefined ? {} : { segments: options.segments }),
    lug: {
      ...(options.e === undefined ? {} : { e: options.e }),
      ...(options.thickness === undefined ? {} : { thickness: options.thickness }),
      ...(options.length === undefined ? {} : { length: options.length }),
    },
  });
  if (!shape.ok) return shape;
  const { fit, n, r, t2, length } = shape.value;
  const m = model();
  eyePlate(m, name, r, length, 1, vertexRadius(fit.holeMid / 2, n), n, -t2 / 2, t2);
  m.assign(sel.all(), 'steel');
  return finishPart(
    m,
    name,
    { axis: [0, 0, 0], end: [length, 0, 0] },
    {
      hole: fit.holeMid,
      shaft: fit.shaftMid,
      radialGap: fit.clearanceMid / 2,
      edge: r,
      thickness: t2,
      segments: n,
    },
  );
}

export interface ClevisOptions extends RecipeNaming {
  /** Nominal pin diameter (meters). */
  readonly d: number;
  readonly fit?: FitClass;
  /** Edge distance of the cheeks as e/D (default 1.5, at least 1.5). */
  readonly e?: number;
  /** Cheek thickness (default 0.5 d). */
  readonly wall?: number;
  /** Width between the cheeks (default d plus twice the joint's axial gap). */
  readonly slot?: number;
  /** `double` (default): two cheeks; `single`: the -Y cheek only. */
  readonly shear?: 'double' | 'single';
  readonly segments?: number;
}

/**
 * A clevis about the +Y pin axis (`<name>`, slot `steel`): cheeks with bores at the ISO 286
 * hole mid size either side of a `slot` centred on y = 0, rounded at the bore end, joined by a
 * bridge along -X a quarter diameter behind a lug of edge distance `e` D. Anchors `axis`,
 * `base` (the bridge's back); dimensions `hole`, `shaft`, `radialGap`, `slot`, `wall`, `segments`.
 */
export function clevis(options: ClevisOptions): Result<RecipePart, ModelingError> {
  const name = options.name ?? 'clevis';
  const gap = Math.max(0.0002, 0.02 * options.d);
  const slot = options.slot ?? options.d + 2 * gap;
  const shape = shapeOf(name, {
    d: options.d,
    ...(options.fit === undefined ? {} : { fit: options.fit }),
    ...(options.segments === undefined ? {} : { segments: options.segments }),
    ...(options.wall === undefined ? {} : { wall: options.wall }),
    ...(options.shear === undefined ? {} : { shear: options.shear }),
    lug: { ...(options.e === undefined ? {} : { e: options.e }), thickness: slot },
    gap: 0,
  });
  if (!shape.ok) return shape;
  const body = clevisBody(shape.value, name);
  if (!body.ok) return body;
  const m = model();
  m.append(body.value);
  m.assign(sel.all(), 'steel');
  const { d, r, t1, fit } = shape.value;
  return finishPart(
    m,
    name,
    { axis: [0, 0, 0], base: [-(r + Math.max(0.25 * d, 0.002) + Math.max(t1, 0.5 * d)), 0, 0] },
    {
      hole: fit.holeMid,
      shaft: fit.shaftMid,
      radialGap: fit.clearanceMid / 2,
      slot,
      wall: t1,
      segments: shape.value.n,
    },
  );
}

export interface HingeOptions extends RecipeNaming {
  /** Length along the pin axis (+Y), centred on y = 0 (meters). */
  readonly length: number;
  /** Leaf width from the knuckle to the free edge. */
  readonly leafWidth: number;
  /** Leaf plate thickness. */
  readonly thickness: number;
  /** Pin diameter. */
  readonly pin: number;
  /** Knuckle count, odd: leaf A owns the even ones, including both ends (default 5). */
  readonly knuckles?: number;
  /** Screw holes per leaf (default 3). */
  readonly holes?: number;
  /** Angle between the leaves in degrees, 180 = flat open (default 180). */
  readonly openAngle?: number;
  /** Extra pin length above the top knuckle, for a spring or a cap (default 0). */
  readonly pinOverhang?: number;
  /** Segments around the pin (default 24). */
  readonly segments?: number;
}

/** Declared ranges; leaf sizes and the pin scale with the length. */
export const HINGE_RANGES = {
  length: [0.02, 1],
  leafWidthLengths: [0.25, 1],
  thicknessLengths: [0.01, 0.05],
  pinLengths: [0.02, 0.12],
  knuckles: [3, 9],
  holes: [0, 6],
  openAngle: [20, 340],
  segments: [12, 48],
} as const satisfies Record<string, Range>;

function leaf(
  m: Model,
  label: string,
  from: number,
  width: number,
  length: number,
  thickness: number,
): void {
  m.extrudePolygon({
    points: [
      [from, -length / 2],
      [from + width, -length / 2],
      [from + width, length / 2],
      [from, length / 2],
    ],
    depth: thickness,
    label,
  });
  m.translate(sel.createdBy(label), [0, 0, -thickness / 2]);
}

/**
 * Butt hinge about the +Y pin axis: two leaves with countersunk screw holes (the
 * countersinks keep the leaf label, role `countersink`)
 * (`<name>-leaf-a` along +X, `<name>-leaf-b` turned to `openAngle`), alternating
 * hollow knuckles (`<name>-knuckle-a`, `<name>-knuckle-b`) and a headed pin
 * (`<name>-pin`, slot `chrome`); leaves and knuckles use slot `steel`. Parts clear
 * each other: knuckles by an axial gap, the pin by a radial clearance. Leaf B and its
 * knuckles are tagged `<name>-b` for opening the hinge later about the Y axis.
 * Anchors: `axisTop`, `axisBottom`, `knuckleTop`; dimensions: `knuckleRadius`, `pinRadius`,
 * `headRadius`.
 */
export function hinge(options: HingeOptions): Result<RecipePart, ModelingError> {
  const name = options.name ?? 'hinge';
  const { length, leafWidth, thickness, pin } = options;
  const knuckles = options.knuckles ?? 5;
  const holes = options.holes ?? 3;
  const openAngle = options.openAngle ?? 180;
  const segments = options.segments ?? 24;
  const overhang = options.pinOverhang ?? 0;
  const checked = checkRanges([
    ['length', length, HINGE_RANGES.length],
    ['leafWidth', leafWidth, [length * 0.25, length]],
    ['thickness', thickness, [length * 0.01, length * 0.05]],
    ['pin', pin, [length * 0.02, length * 0.12]],
    ['knuckles', knuckles, HINGE_RANGES.knuckles, true],
    ['holes', holes, HINGE_RANGES.holes, true],
    ['openAngle', openAngle, HINGE_RANGES.openAngle],
    ['segments', segments, HINGE_RANGES.segments, true],
    ['pinOverhang', overhang, [0, length * 0.5]],
  ]);
  if (!checked.ok) return checked;
  if (knuckles % 2 === 0) {
    return invalidArgument('knuckles is odd', { knuckles }, 'pass an odd knuckle count');
  }
  const hole = Math.min(leafWidth * 0.12, length / (holes * 2 + 1) / 2, thickness * 1.6);
  const bore = (pin / 2) * 1.06;
  const knuckle = bore + Math.max(thickness, pin * 0.25);
  const gap = length * 0.006;
  const pitch = (length - gap * (knuckles - 1)) / knuckles;
  const from = knuckle * 1.02;
  const closest = degrees(2 * atan2(thickness / 2, from)) + 2;
  const angleOk = inRange('openAngle', openAngle, [closest, 360 - closest]);
  if (!angleOk.ok) return angleOk;
  const m = model();
  // A second boolean on a target holding an already-holed plate can fail to re-triangulate
  // its keyhole faces, so each leaf is cut in its own session and appended.
  const rim = hole + Math.min(0.4 * hole, 0.45 * thickness);
  const rows = Array.from({ length: holes }, (_, i) => (length * (i + 0.5)) / holes - length / 2);
  for (const [label, turned] of [
    [`${name}-leaf-a`, false],
    [`${name}-leaf-b`, true],
  ] as const) {
    const part = model();
    leaf(part, label, from, leafWidth, length, thickness);
    if (holes > 0) {
      // 90 degree countersinks for flat-head screws on the face both leaves show when the
      // hinge lies flat (+Z): leaf B is turned over afterwards, so its countersinks go in
      // its bottom. Cutting before the turn keeps the target coordinates exact.
      part.hole(sel.createdBy(label, turned ? 'bottom' : 'top'), {
        kind: 'countersink',
        diameter: 2 * hole,
        countersink: { diameter: 2 * rim },
        depth: 'through',
        centers: rows.map((y) => [from + leafWidth * 0.55, turned ? -y : y] as const),
        segments: 16,
        label,
      });
    }
    if (turned) part.rotate(sel.createdBy(label), 'y', 180);
    m.append(part);
  }
  for (let i = 0; i < knuckles; i++) {
    const y0 = -length / 2 + i * (pitch + gap);
    m.revolve({
      points: [
        [bore, y0],
        [knuckle, y0],
        [knuckle, y0 + pitch],
        [bore, y0 + pitch],
        [bore, y0],
      ],
      segments,
      label: `${name}-knuckle-${i % 2 === 0 ? 'a' : 'b'}`,
    });
  }
  const head = length * 0.03;
  const end = length / 2 + gap;
  const rp = pin / 2;
  m.revolve({
    points: [
      [0, -end - head],
      [knuckle * 0.9, -end - head],
      [knuckle * 0.9, -end],
      [rp, -end],
      [rp, end + overhang],
      [knuckle * 0.9, end + overhang],
      [knuckle * 0.9, end + overhang + head],
      [0, end + overhang + head],
    ],
    segments,
    label: `${name}-pin`,
  });
  const partB = sel.createdBy(`${name}-leaf-b`).or(sel.createdBy(`${name}-knuckle-b`));
  m.tag(partB, `${name}-b`);
  if (openAngle !== 180) m.rotate(sel.tag(`${name}-b`), 'y', 180 - openAngle);
  m.assign(sel.all(), 'steel');
  m.assign(sel.createdBy(`${name}-pin`), 'chrome');
  return finishPart(
    m,
    name,
    {
      axisTop: [0, end + overhang + head, 0],
      axisBottom: [0, -end - head, 0],
      knuckleTop: [0, length / 2, 0],
    },
    { knuckleRadius: knuckle, pinRadius: rp, headRadius: knuckle * 0.9, leafFrom: from, hole, gap },
  );
}

export interface BallBearingOptions extends RecipeNaming {
  /** Inner (bore) diameter (meters). */
  readonly bore: number;
  readonly outer: number;
  /** Width along +Y, centred on y = 0. */
  readonly width: number;
  /** Number of balls (default: as many as fit with a 10% gap). */
  readonly balls?: number;
  /** Segments around the axis (default 48). */
  readonly segments?: number;
}

/** Declared ranges; `outer` is a multiple of the bore and `width` of the radial section. */
export const BALL_BEARING_RANGES = {
  bore: [0.003, 0.3],
  outerBores: [1.6, 3.2],
  widthSections: [0.65, 1.4],
  segments: [24, 96],
} as const satisfies Record<string, Range>;

const arc = (cx: number, radius: number, from: number, to: number, n: number): Point2[] =>
  arc2d(radius, from, to, n, [cx, 0]);

/**
 * Deep-groove ball bearing about +Y: inner and outer races with a ball groove
 * (labels `<name>-inner`, `<name>-outer`, slot `steel`) and balls on the pitch circle
 * (`<name>-ball`, slot `chrome`). Balls clear the grooves by 3% of their diameter.
 * Anchors: `center`; dimensions: `ballDiameter`, `pitchRadius`, `balls`.
 */
export function ballBearing(options: BallBearingOptions): Result<RecipePart, ModelingError> {
  const name = options.name ?? 'bearing';
  const { bore, outer, width } = options;
  const segments = options.segments ?? 48;
  const section = (outer - bore) / 2;
  const pitch = (outer + bore) / 4;
  const ball = 0.6 * section;
  const fit = Math.floor((2 * Math.PI * pitch) / (1.1 * ball));
  const balls = options.balls ?? fit;
  const checked = checkRanges([
    ['bore', bore, BALL_BEARING_RANGES.bore],
    ['outer', outer, [bore * 1.6, bore * 3.2]],
    ['width', width, [section * 0.65, section * 1.4]],
    ['balls', balls, [3, fit], true],
    ['segments', segments, BALL_BEARING_RANGES.segments, true],
  ]);
  if (!checked.ok) return checked;
  const groove = 0.53 * ball;
  const shoulder = 0.35 * ball;
  const opening = atan2(Math.sqrt(groove * groove - shoulder * shoulder), shoulder);
  const ri = pitch - shoulder;
  const ro = pitch + shoulder;
  const h = width / 2;
  const n = 10;
  const m = model();
  m.revolve({
    points: [
      [bore / 2, -h],
      [ri, -h],
      ...arc(pitch, groove, Math.PI + opening, Math.PI - opening, n),
      [ri, h],
      [bore / 2, h],
      [bore / 2, -h],
    ],
    segments,
    label: `${name}-inner`,
  });
  m.revolve({
    points: [
      [ro, -h],
      [outer / 2, -h],
      [outer / 2, h],
      [ro, h],
      ...arc(pitch, groove, opening, -opening, n),
      [ro, -h],
    ],
    segments,
    label: `${name}-outer`,
  });
  for (let k = 0; k < balls; k++) {
    const a = (2 * Math.PI * k) / balls;
    m.sphere({
      radius: ball / 2,
      widthSegments: 16,
      heightSegments: 10,
      center: [pitch * sin(a), 0, pitch * cos(a)],
      label: `${name}-ball`,
    });
  }
  m.assign(sel.createdBy(`${name}-inner`).or(sel.createdBy(`${name}-outer`)), 'steel');
  m.assign(sel.createdBy(`${name}-ball`), 'chrome');
  return finishPart(
    m,
    name,
    { center: [0, 0, 0] },
    { ballDiameter: ball, pitchRadius: pitch, balls, bore, outer, width },
  );
}
