import { ok, type Result } from '@forgeax/engine-types';
import { acos } from '../brep/vec';
import { atan2, cos, hypot2, sin } from '../dmath';
import { invalidArgument, type ModelingError } from '../errors';
import type { Tuple3 } from '../geom';
import { type Model, model } from '../model';
import type { Point2 } from '../primitives';
import { sel } from '../selectors';
import {
  checkRanges,
  circle,
  degrees,
  finishPart,
  type Range,
  type RecipeNaming,
  type RecipePart,
  scaled,
} from './common';

export { scaled };

/** Nose clearance from the root corner along the stop face (m): 0.02 mm. */
const NOSE_CLEARANCE = 2e-5;
/** Flank clearance past the previous tooth's tip, in tip radii. */
const FLANK_CLEARANCE_TIPS = 0.01;
/** Smallest share of the tooth stop face the lever bears on. */
const BEARING_SHARE = 0.4;
/** Lever beak beyond the tooth tip, in tooth depths. */
const BEAK_DEPTHS = 0.3;
/** Pivot boss radius, in tip radii. */
const BOSS_TIPS = 0.14;
/** Bar foot width as a share of the boss radius: the foot ends inside the boss. */
const FOOT_SHARE = 0.8;
/** Lever rotation bracket about the pivot (radians): every lifted pose lies outside it. */
const BRACKET = (25 * Math.PI) / 180;
/** Resting-angle search step (radians): 0.05 degrees. */
const SEARCH_STEP = (0.05 * Math.PI) / 180;
/** Bisection iterations after the first overlapping step. */
const BISECT = 60;
/** Wheel angle grid across one pitch (radians): 0.25 degrees. */
const GRID_STEP = (0.25 * Math.PI) / 180;
/** Release circle beyond the tip radius, as a share of the tip radius. */
const RELEASE_MARGIN = 0.02;
/** Pivot-to-nose length of the lever, in tip radii; with the boss radius it keeps the boss outside the wheel. */
export const LEVER_TIPS = 1.2;
/** Seat contact tolerance (m): the seat is flush, so a seated lever penetrates by ~0. */
export const SEAT_TOLERANCE = 1e-6;
/** Largest resting angle at wheel angle 0 (radians) that still counts as the built seat. */
const SEAT_ANGLE_TOLERANCE = 1e-9;

/** Declared ranges; tooth depth and width scale with the tip radius. */
export const LOCKING_RANGES = {
  teeth: [8, 16],
  toothDepthTips: [0.05, 0.25],
  widthTips: [0.2, 1],
  toothLandPitches: [0, 0.15],
  boreRootDiameters: [0, 1],
} as const satisfies Record<string, Range>;

/** A locking ratchet wheel: its teeth and the stop face their lever bears on. */
export interface LockingOptions extends RecipeNaming {
  /** Number of teeth around the wheel. */
  readonly teeth: number;
  /** Tooth tip radius, meters. */
  readonly tipRadius: number;
  /** Radial depth of a tooth from tip to root, meters. */
  readonly toothDepth: number;
  /** Wheel thickness along Z, meters (the lever matches it). */
  readonly width: number;
  /** Flat land at each tip as a fraction of the pitch (default 0.05). */
  readonly toothLand?: number;
  /** Bore diameter, meters (default 0: a solid wheel). */
  readonly bore?: number;
  /** Free drive direction; the lever blocks the opposite turn (default 'ccw'). */
  readonly direction?: 'ccw' | 'cw';
}

/** Wheel outline; tooth 0's stop face lies on ray 0 and the free turn is ccw (before mirroring). */
export interface Outline {
  readonly name: string;
  readonly teeth: number;
  readonly tip: number;
  readonly depth: number;
  readonly root: number;
  readonly width: number;
  readonly bore: number;
  readonly pitch: number;
  readonly landAngle: number;
  readonly sign: 1 | -1;
  /** Length of the tooth stop face the lever bears on (m). */
  readonly bearing: number;
  /** Nose corner at the seat: the inner end of the bearing face. */
  readonly noseRadius: number;
  /** Wheel outline, closed by the tooth ramps. */
  readonly profile: Point2[];
}

/** Lever geometry hanging from tooth 0's stop face, its pivot on the stop-face normal. */
export interface Lever {
  /** Pivot to nose distance (m). */
  readonly length: number;
  /** Nose at the seat. */
  readonly nose: Point2;
  /** Lever pivot. */
  readonly pivot: Point2;
  /** Lever bar outline at the seat: foot at the pivot, bearing face and beak on ray 0. */
  readonly bar: Point2[];
  /** Pivot boss outline. */
  readonly boss: Point2[];
}

export type Locking = Outline & Lever;

/** Mirrors an outline for the cw hand; the mirrored winding is reversed to keep it counter-clockwise. */
function mirrored(points: readonly Point2[], sign: 1 | -1): Point2[] {
  return sign === 1 ? [...points] : points.map(([x, y]): Point2 => [x, -y]).reverse();
}

export function wheelOutline(
  options: LockingOptions,
  defaultName: string,
): Result<Outline, ModelingError> {
  const name = options.name ?? defaultName;
  const { teeth, tipRadius: tip, toothDepth: depth, width } = options;
  const bore = options.bore ?? 0;
  const direction = options.direction ?? 'ccw';
  const land = options.toothLand ?? 0.05;
  const checked = checkRanges([
    ['teeth', teeth, LOCKING_RANGES.teeth, true],
    ['tipRadius', tip, [0.002, 0.5]],
    ['toothDepth', depth, scaled(tip, LOCKING_RANGES.toothDepthTips)],
    ['width', width, scaled(tip, LOCKING_RANGES.widthTips)],
    ['toothLand', land, LOCKING_RANGES.toothLandPitches],
    ['bore', bore, scaled(tip - depth, LOCKING_RANGES.boreRootDiameters)],
  ]);
  if (!checked.ok) return checked;
  if (direction !== 'ccw' && direction !== 'cw') {
    return invalidArgument(
      "direction is 'ccw' or 'cw'",
      { direction },
      'choose the free drive direction',
    );
  }
  const sign: 1 | -1 = direction === 'ccw' ? 1 : -1;
  const root = tip - depth;
  const pitch = (2 * Math.PI) / teeth;
  const landAngle = land * pitch;

  // Tooth k: radial stop face at k * pitch (root to tip), tip land to k * pitch + land, then a
  // ramp down to the root at (k + 1) * pitch.
  const points: Point2[] = [];
  for (let k = 0; k < teeth; k++) {
    const a = k * pitch;
    points.push(
      [root * cos(a), root * sin(a)],
      [tip * cos(a), tip * sin(a)],
      [tip * cos(a + landAngle), tip * sin(a + landAngle)],
    );
  }

  // The lever hangs from tooth 0's stop face (ray 0) into the notch below it. Its pivot lies on
  // the stop-face normal through the nose, so every point of the bearing face leaves the tooth
  // when the lever lifts and the locking force passes through the pivot. The wheel-side flank is
  // that same normal: it clears the previous tooth when the nose sits outside both the root corner
  // and that tooth's tip, whose largest reach along the stop face is tip * cos(pitch - land).
  const reach = tip * cos(pitch - landAngle);
  const noseRadius = Math.max(root + NOSE_CLEARANCE, reach + FLANK_CLEARANCE_TIPS * tip);
  const bearing = tip - noseRadius;
  if (bearing < BEARING_SHARE * depth) {
    return invalidArgument(
      'the previous tooth leaves the pawl too little of the stop face to bear on',
      { teeth, toothDepth: depth, bearing, required: BEARING_SHARE * depth },
      'use fewer teeth or a shallower tooth',
    );
  }
  return ok({
    name,
    teeth,
    tip,
    depth,
    root,
    width,
    bore,
    pitch,
    landAngle,
    sign,
    bearing,
    noseRadius,
    profile: mirrored(points, sign),
  });
}

/** Lever geometry for a pivot `leverTips` tip radii from the nose, in the wheel's own frame. */
export function leverOf(o: Outline, leverTips: number): Lever {
  const length = leverTips * o.tip;
  const bossRadius = BOSS_TIPS * o.tip;
  const nr = o.noseRadius;
  const bar: Point2[] = [
    [nr, -length],
    [nr + FOOT_SHARE * bossRadius, -length],
    [o.tip + BEAK_DEPTHS * o.depth, 0],
    [nr, 0],
  ];
  return {
    length,
    nose: [nr, 0],
    pivot: [nr, o.sign * -length],
    bar: mirrored(bar, o.sign),
    boss: mirrored(circle(bossRadius, 32, [nr, -length]), o.sign),
  };
}

export function locking(
  options: LockingOptions,
  leverTips: number,
  defaultName: string,
): Result<Locking, ModelingError> {
  const o = wheelOutline(options, defaultName);
  if (!o.ok) return o;
  return ok({ ...o.value, ...leverOf(o.value, leverTips) });
}

/** Lever outline at joint angle `beta` (radians) about the pivot. */
function barAt(l: Locking, beta: number): Point2[] {
  const [px, py] = l.pivot;
  return l.bar.map(([x, y]) => {
    const dx = x - px;
    const dy = y - py;
    return [px + dx * cos(beta) - dy * sin(beta), py + dx * sin(beta) + dy * cos(beta)];
  });
}

function rotate([x, y]: Point2, angle: number): Point2 {
  return [x * cos(angle) - y * sin(angle), x * sin(angle) + y * cos(angle)];
}

function cross(o: Point2, a: Point2, b: Point2): number {
  return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
}

/** Proper crossing only: touching or collinear segments do not count. */
function segmentsCross(a: Point2, b: Point2, c: Point2, d: Point2): boolean {
  const d1 = cross(c, d, a);
  const d2 = cross(c, d, b);
  const d3 = cross(a, b, c);
  const d4 = cross(a, b, d);
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
}

/** Even-odd point-in-polygon; a point on an edge is not inside. */
function inside(p: Point2, poly: readonly Point2[]): boolean {
  let hit = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i] as Point2;
    const b = poly[j] as Point2;
    if (
      cross(a, b, p) === 0 &&
      Math.min(a[0], b[0]) <= p[0] &&
      p[0] <= Math.max(a[0], b[0]) &&
      Math.min(a[1], b[1]) <= p[1] &&
      p[1] <= Math.max(a[1], b[1])
    ) {
      return false;
    }
    if (
      a[1] > p[1] !== b[1] > p[1] &&
      p[0] < ((b[0] - a[0]) * (p[1] - a[1])) / (b[1] - a[1]) + a[0]
    ) {
      hit = !hit;
    }
  }
  return hit;
}

/** True when the two closed polygons share interior area; flush contact is free. */
function overlaps(a: readonly Point2[], b: readonly Point2[]): boolean {
  if (a.some((p) => inside(p, b)) || b.some((p) => inside(p, a))) return true;
  for (let i = 0; i < a.length; i++) {
    for (let j = 0; j < b.length; j++) {
      if (
        segmentsCross(
          a[i] as Point2,
          a[(i + 1) % a.length] as Point2,
          b[j] as Point2,
          b[(j + 1) % b.length] as Point2,
        )
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Whether the lever at joint angle `beta` overlaps the turned wheel outline. The boss is left
 * out: it turns about its own centre and lies outside the tip circle (lever - boss > 1 tip).
 */
function hits(l: Locking, wheel: readonly Point2[], beta: number): boolean {
  return overlaps(barAt(l, beta), wheel);
}

/**
 * Lever joint angle (radians) at which the lever rests on the wheel turned by `wheelAngle`
 * (radians). The search starts from the clear side of the bracket, steps toward the wheel in
 * `SEARCH_STEP` increments until the first overlap, then bisects between the last free and first
 * overlapping angles. The last free angle is the resting contact.
 */
export function restingAngle(l: Locking, wheelAngle: number): number | undefined {
  const wheel = l.profile.map((p) => rotate(p, wheelAngle));
  const clear = (beta: number): boolean => !hits(l, wheel, beta);
  const lowClear = clear(-BRACKET);
  const highClear = clear(BRACKET);
  if (lowClear === highClear) return undefined;
  const from = lowClear ? -BRACKET : BRACKET;
  const to = lowClear ? BRACKET : -BRACKET;
  const steps = Math.ceil(Math.abs(to - from) / SEARCH_STEP);
  let prev = from;
  for (let i = 1; i <= steps; i++) {
    const beta = from + ((to - from) * i) / steps;
    if (!clear(beta)) {
      let free = prev;
      let blocked = beta;
      for (let k = 0; k < BISECT; k++) {
        const mid = (free + blocked) / 2;
        if (clear(mid)) free = mid;
        else blocked = mid;
      }
      return free;
    }
    prev = beta;
  }
  return undefined;
}

/**
 * Proves that the built seat is the resting pose at wheel angle 0 and that every wheel angle
 * across one pitch admits a resting contact. `options` supplies the detail of a refusal.
 */
export function checkSeat(l: Locking, options: LockingOptions): Result<void, ModelingError> {
  const seat = restingAngle(l, 0);
  if (seat === undefined || Math.abs(seat) > SEAT_ANGLE_TOLERANCE) {
    return invalidArgument(
      'the pawl does not rest flush on the stop face at wheel angle 0',
      { teeth: options.teeth, toothDepth: options.toothDepth, restingAngle: seat },
      'use fewer teeth, a shallower tooth or a smaller land',
    );
  }
  for (let k = 1; k * GRID_STEP < l.pitch; k++) {
    if (restingAngle(l, k * GRID_STEP) === undefined) {
      return invalidArgument(
        'the pawl finds no resting contact on the wheel across one pitch',
        {
          teeth: options.teeth,
          toothDepth: options.toothDepth,
          wheelAngle: degrees(k * GRID_STEP),
        },
        'use fewer teeth, a shallower tooth or a smaller land',
      );
    }
  }
  return ok(undefined);
}

function wrapAngle(a: number): number {
  return atan2(sin(a), cos(a));
}

/**
 * Closed-form lever angle (radians, ccw about the pivot, zero at the seat) that carries the nose
 * out to the release radius `tip * (1 + RELEASE_MARGIN)`. The nose moves on a circle of radius
 * `length` about the pivot; the release circle about the wheel centre meets it where the law of
 * cosines puts the angle `gamma` from the pivot-to-centre direction, on the side the nose already
 * sits. `undefined` when the two circles do not meet.
 */
export function releaseAngle(l: Locking): number | undefined {
  const radius = l.tip * (1 + RELEASE_MARGIN);
  const [px, py] = l.pivot;
  const d = hypot2(px, py);
  const cosGamma = (l.length * l.length + d * d - radius * radius) / (2 * l.length * d);
  if (!(cosGamma >= -1 && cosGamma <= 1)) return undefined;
  const gamma = acos(cosGamma);
  const toCentre = atan2(-py, -px);
  const start = atan2(l.nose[1] - py, l.nose[0] - px);
  const side = wrapAngle(start - toCentre) >= 0 ? 1 : -1;
  return wrapAngle(toCentre + side * gamma - start);
}

/** The wheel model: the outline extruded across the face width, with the given holes. */
export function wheelModel(g: Outline, label: string, holes: Point2[][]): Model {
  const m = model();
  m.extrudePolygon({ points: g.profile, holes, depth: g.width, label });
  m.translate(sel.all(), [0, 0, -g.width / 2]);
  return m;
}

/** The lever model: bar and boss extruded across the face width and unioned. */
export function leverModel(l: Locking, label: string): Model {
  const m = model();
  m.extrudePolygon({ points: l.bar, holes: [], depth: l.width, label });
  const boss = model();
  boss.extrudePolygon({ points: l.boss, holes: [], depth: l.width, label });
  m.union(boss);
  m.translate(sel.all(), [0, 0, -l.width / 2]);
  return m;
}

/** Standard gravity (m/s^2), the value used by the moment balance of `steelyardStop`. */
export const STANDARD_GRAVITY = 9.80665;
/** Default lever length, in tip radii: the middle of the declared 2.5 to 3.5 range. */
const DEFAULT_LEVER_TIPS = 3;
/** Rim wall between the spoke openings and the tooth roots, as a share of the tooth depth. */
const RIM_WALL_SHARE = 0.5;
/** Samples per spoke-opening arc. */
const ARC_SAMPLES = 8;

/** Declared ranges, relative to the tip radius. */
export const ESCAPEMENT_RANGES = {
  hubTips: [0.1, 0.8],
  spokeWidthTips: [0.02, 0.4],
  leverTips: [2.5, 3.5],
} as const satisfies Record<string, Range>;

export interface EscapementWheelOptions extends LockingOptions {
  /** Hub radius where the spoke openings start, meters. */
  readonly hubRadius: number;
  /** Spoke width at mid radius, meters (the solid between two openings). */
  readonly spokeWidth: number;
}

/** Drive hand: the wheel is driven ccw into the stop, which releases only for a cw turn. */
const DRIVE_DIRECTION = 'cw';

export interface SteelyardStopOptions extends LockingOptions {
  /** Pivot to nose length, in tip radii (default 3). */
  readonly leverTips?: number;
  /** Driving torque the wheel applies at the nose, N*m. */
  readonly torque: number;
}

/**
 * Single-lever detent: the steelyard stop lifts, passes one tooth, and drops, so it locks and releases
 * one tooth per lift. There are no pallets, and it does not time itself (the beat is the wheel pitch
 * and the lever geometry).
 *
 * Escapement wheel about +Z: the locking-tooth outline shared with `ratchet`, plus spoke openings
 * between the hub and the rim wall under the tooth roots. The stop is a separate recipe
 * (`steelyardStop`) built in the same frame. Dimensions: teeth, pitch, rootRadius, tipRadius,
 * toothDepth, toothLand, hubRadius, spokeWidth, width, bore. Anchor: `hub` (origin). Parts: `<name>`.
 */
export function escapementWheel(
  options: EscapementWheelOptions,
): Result<RecipePart, ModelingError> {
  const name = options.name ?? 'escapement-wheel';
  const o = wheelOutline({ direction: DRIVE_DIRECTION, ...options, name }, name);
  if (!o.ok) return o;
  const g = o.value;
  const { hubRadius: hub, spokeWidth } = options;
  const rimWall = g.root - RIM_WALL_SHARE * g.depth;
  const checked = checkRanges([
    ['hubRadius', hub, scaled(g.tip, ESCAPEMENT_RANGES.hubTips)],
    ['spokeWidth', spokeWidth, scaled(g.tip, ESCAPEMENT_RANGES.spokeWidthTips)],
  ]);
  if (!checked.ok) return checked;
  if (!(hub < rimWall)) {
    return invalidArgument(
      'the hub must lie inside the rim wall under the tooth roots',
      { hubRadius: hub, rimWallRadius: rimWall },
      'reduce the hub radius or the tooth depth',
    );
  }
  const spokeHalf = spokeWidth / (2 * ((hub + rimWall) / 2));
  // Each opening spans one half-pitch on either side of its tooth, less the spoke web.
  const span = g.pitch / 2 - spokeHalf;
  if (!(span > 0.02)) {
    return invalidArgument(
      'the spokes leave no room for the spoke openings',
      { teeth: g.teeth, spokeWidth },
      'use fewer teeth or a narrower spoke',
    );
  }
  if (g.bore > 0 && !(g.bore / 2 < hub)) {
    return invalidArgument(
      'the bore reaches the spoke openings',
      { bore: g.bore, hubRadius: hub },
      'reduce the bore',
    );
  }
  const holes: Point2[][] = [];
  for (let k = 0; k < g.teeth; k++) {
    const centre = g.pitch * (k + 0.5);
    const opening: Point2[] = [];
    for (let j = 0; j <= ARC_SAMPLES; j++) {
      const phi = centre - span + (2 * span * j) / ARC_SAMPLES;
      opening.push([rimWall * cos(phi), rimWall * sin(phi)]);
    }
    for (let j = ARC_SAMPLES; j >= 0; j--) {
      const phi = centre - span + (2 * span * j) / ARC_SAMPLES;
      opening.push([hub * cos(phi), hub * sin(phi)]);
    }
    holes.push(opening);
  }
  if (g.bore > 0) holes.push(circle(g.bore / 2, 32));
  return finishPart(
    wheelModel(g, name, holes),
    name,
    { hub: [0, 0, 0] },
    {
      teeth: g.teeth,
      pitch: degrees(g.pitch),
      rootRadius: g.root,
      tipRadius: g.tip,
      toothDepth: g.depth,
      toothLand: degrees(g.landAngle),
      hubRadius: hub,
      spokeWidth,
      width: g.width,
      bore: g.bore,
    },
  );
}

/**
 * Steelyard stop: a lever whose nose rests on the locking face of `escapementWheel`, built in the
 * wheel's frame. Its pivot is `leverTips` tip radii from the nose (default 3). The trip mass
 * balances the wheel torque T at the nose by `m * g * L = T`, so `tripMass = T / (g * L)` with
 * g = `STANDARD_GRAVITY`. Zero joint angle is the built seat. Anchors: `pivot`, `nose`.
 * Parts: `<name>`.
 */
export function steelyardStop(options: SteelyardStopOptions): Result<RecipePart, ModelingError> {
  const name = options.name ?? 'steelyard-stop';
  const leverTips = options.leverTips ?? DEFAULT_LEVER_TIPS;
  const { torque } = options;
  const checked = checkRanges([
    ['leverTips', leverTips, ESCAPEMENT_RANGES.leverTips],
    ['torque', torque, [1e-9, 100]],
  ]);
  if (!checked.ok) return checked;
  const l = locking({ direction: DRIVE_DIRECTION, ...options, name }, leverTips, name);
  if (!l.ok) return l;
  const seat = checkSeat(l.value, options);
  if (!seat.ok) return seat;
  const g = l.value;
  return finishPart(
    leverModel(g, name),
    name,
    { pivot: [g.pivot[0], g.pivot[1], 0], nose: [g.nose[0], g.nose[1], 0] },
    {
      leverTips,
      length: g.length,
      width: g.width,
      torque,
      tripMass: torque / (STANDARD_GRAVITY * g.length),
    },
  );
}

/**
 * Lever joint angle (degrees, zero at the built seat) that lifts the nose clear of the tooth tips,
 * out to `tip * (1 + RELEASE_MARGIN)`. Closed form from the lever length and the pivot position.
 */
export function escapementReleaseAngle(
  options: SteelyardStopOptions,
): Result<number, ModelingError> {
  const leverTips = options.leverTips ?? DEFAULT_LEVER_TIPS;
  const l = locking(
    { direction: DRIVE_DIRECTION, ...options, name: options.name ?? 'steelyard-stop' },
    leverTips,
    'steelyard-stop',
  );
  if (!l.ok) return l;
  const beta = releaseAngle(l.value);
  if (beta === undefined) {
    return invalidArgument(
      'the lever cannot be lifted clear of the tooth tips',
      { teeth: options.teeth, leverTips },
      'lengthen the lever or reduce the tooth depth',
    );
  }
  return ok(degrees(beta));
}

/**
 * Stop joint angle (degrees, zero at the built seat) at which the nose rests on the wheel turned by
 * `wheelAngle` (degrees). Mirrors `ratchetPawlAngle` for the escapement stop.
 */
export function escapementStopAngle(
  options: SteelyardStopOptions,
  wheelAngle: number,
): Result<number, ModelingError> {
  const leverTips = options.leverTips ?? DEFAULT_LEVER_TIPS;
  const l = locking(
    { direction: DRIVE_DIRECTION, ...options, name: options.name ?? 'steelyard-stop' },
    leverTips,
    'steelyard-stop',
  );
  if (!l.ok) return l;
  const beta = restingAngle(l.value, (wheelAngle * Math.PI) / 180);
  if (beta === undefined) {
    return invalidArgument(
      'the stop finds no resting contact on the wheel at this angle',
      { wheelAngle, teeth: options.teeth },
      'use fewer teeth, a shallower tooth or a smaller land',
    );
  }
  return ok(degrees(beta));
}

export interface PawlOptions extends RecipeNaming {
  /** Pivot to tip distance, meters: the bar from the pivot boss to the engaging end. */
  readonly length: number;
  /** Bar width across its length, meters. */
  readonly width: number;
  /** Extrusion depth along Z, meters. */
  readonly thickness: number;
  /** Pivot boss radius, meters (default 0.6 width). */
  readonly pivotRadius?: number;
}

/** Declared ranges, relative to the bar width (absolute for the width itself). */
export const PAWL_RANGES = {
  width: [0.0001, 0.2],
  lengthWidths: [2, 50],
  thicknessWidths: [0.1, 50],
  pivotWidths: [0.6, 1.5],
} as const satisfies Record<string, Range>;

/**
 * A pawl bar in its own frame: pivot boss at the origin, bar along +X to the engaging end at
 * `length`, centred on Y and Z. Parts: `<name>`.
 */
export function pawl(options: PawlOptions): Result<RecipePart, ModelingError> {
  const name = options.name ?? 'pawl';
  const { length, width, thickness } = options;
  const pivotRadius = options.pivotRadius ?? 0.6 * width;
  const checked = checkRanges([
    ['width', width, PAWL_RANGES.width],
    ['length', length, scaled(width, PAWL_RANGES.lengthWidths)],
    ['thickness', thickness, scaled(width, PAWL_RANGES.thicknessWidths)],
    ['pivotRadius', pivotRadius, scaled(width, PAWL_RANGES.pivotWidths)],
  ]);
  if (!checked.ok) return checked;
  const half = width / 2;
  const bar: Point2[] = [
    [0, -half],
    [length, -half],
    [length, half],
    [0, half],
  ];
  const m = model();
  m.extrudePolygon({ points: bar, holes: [], depth: thickness, label: name });
  m.translate(sel.all(), [0, 0, -thickness / 2]);
  const boss = model();
  boss.extrudePolygon({
    points: circle(pivotRadius, 32),
    holes: [],
    depth: thickness,
    label: name,
  });
  boss.translate(sel.all(), [0, 0, -thickness / 2]);
  m.union(boss);
  return finishPart(
    m,
    name,
    { pivot: [0, 0, 0], tip: [length, 0, 0] },
    { length, width, thickness, pivotRadius },
  );
}

/** A ratchet wheel and its pawl; the same options as the locking tooth geometry. */
export type RatchetOptions = LockingOptions;

/** Declared ranges, re-exported for the ratchet recipe. */
export { LOCKING_RANGES as RATCHET_RANGES };

/**
 * Pawl joint angle (degrees, ccw about the pivot; zero is the built seat) at which the pawl rests
 * on the wheel when the wheel is at `wheelAngle` (degrees, ccw).
 */
export function ratchetPawlAngle(
  options: RatchetOptions,
  wheelAngle: number,
): Result<number, ModelingError> {
  const l = locking(options, LEVER_TIPS, 'ratchet');
  if (!l.ok) return l;
  const beta = restingAngle(l.value, (wheelAngle * Math.PI) / 180);
  if (beta === undefined) {
    return invalidArgument(
      'the pawl finds no resting contact on the wheel at this angle',
      { wheelAngle, teeth: options.teeth, toothDepth: options.toothDepth },
      'use fewer teeth, a shallower tooth or a smaller land',
    );
  }
  return ok(degrees(beta));
}

/**
 * A ratchet wheel and its pawl. The pawl hangs below tooth 0: its bearing face lies flush on the
 * tooth's radial stop face and its pivot sits on the stop-face normal through the nose, so a turn
 * against the free direction loads the pawl along its length and the pawl lifts out of the notch
 * without crossing the tooth. `ratchet` proves that the built pose is the resting pose at wheel
 * angle 0 and that every wheel angle across one pitch admits a resting contact; otherwise it
 * returns `model-invalid-argument`. Parts: `<name>-wheel` (revolute about +Z at `hub`) and
 * `<name>-pawl` (revolute about +Z at `pawlPivot`, built at the seat). They touch at the stop face.
 */
export function ratchet(options: RatchetOptions): Result<RecipePart, ModelingError> {
  const l = locking(options, LEVER_TIPS, 'ratchet');
  if (!l.ok) return l;
  const g = l.value;
  const seat = checkSeat(g, options);
  if (!seat.ok) return seat;

  const wheel = wheelModel(g, `${g.name}-wheel`, g.bore > 0 ? [circle(g.bore / 2, 32)] : []);
  wheel.append(leverModel(g, `${g.name}-pawl`).snapshot(), { tag: `${g.name}-pawl` });

  const pivot: Tuple3 = [g.pivot[0], g.pivot[1], 0];
  const part = finishPart(
    wheel,
    g.name,
    { hub: [0, 0, 0], pawlPivot: pivot, pawlNose: [g.nose[0], g.nose[1], 0] },
    {
      teeth: options.teeth,
      pitch: degrees(g.pitch),
      rootRadius: g.tip - g.depth,
      tipRadius: g.tip,
      toothDepth: g.depth,
      toothLand: degrees(g.landAngle),
      width: g.width,
      bore: g.bore,
      bearing: g.bearing,
      pawlLength: g.length,
    },
  );
  return part.ok
    ? ok({
        ...part.value,
        contacts: [
          {
            parts: [`${g.name}-wheel`, `${g.name}-pawl`],
            kind: 'seat' as const,
            tolerance: SEAT_TOLERANCE,
          },
        ],
      })
    : part;
}
