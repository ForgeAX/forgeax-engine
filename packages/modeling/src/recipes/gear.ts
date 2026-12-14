import { ok, type Result } from '@forgeax/engine-types';
import { minOf, pushAll } from '../arrays';
import { acos } from '../brep/vec';
import { atan, atan2, cos, hypot2, sin } from '../dmath';
import { degenerateGeometry, invalidArgument, type ModelingError } from '../errors';
import type { Tuple3 } from '../geom';
import { type Model, model } from '../model';
import { signedArea } from '../polygon2d';
import type { Point2 } from '../primitives';
import { sel } from '../selectors';
import {
  arc2d,
  checkRanges,
  circle,
  degrees,
  extrudedPart,
  finishPart,
  inRange,
  polar,
  type Range,
  type RecipeNaming,
  type RecipePart,
  scaled,
} from './common';

export interface GearOptions extends RecipeNaming {
  /** Module m = pitch diameter / teeth (meters). */
  readonly module: number;
  readonly teeth: number;
  /** Face width along +Z, centred on z = 0 (meters). */
  readonly width: number;
  /** Bore diameter (default: 0.6 x pitch radius, at most 1.2 x the rim radius). */
  readonly bore?: number;
  /** Pressure angle in degrees (default 20). */
  readonly pressureAngle?: number;
  /** Lightening holes through the web between hub and rim (default 0). */
  readonly webHoles?: number;
  /** Segments per involute flank (default 4). */
  readonly flankSegments?: number;
  /**
   * Width of the 45 degree chamfers on both tooth rims and on the bore (meters, default
   * 0.08 x module; 0 = sharp). Each chamfer stays below a quarter of the tooth tip land and
   * of the face width, so the declared ranges never clamp it.
   */
  readonly chamfer?: number;
  /** Hub protrusion beyond each gear face (meters, default 0 = flush, no separate hub). */
  readonly hubLength?: number;
  /** Hub outer diameter (default: bore + 2 x max(module, 0.2 x bore), within the web). */
  readonly hubDiameter?: number;
}

/** Declared ranges; `width` is given in modules here, `bore` is limited by the root circle. */
export const GEAR_RANGES = {
  module: [0.0005, 0.02],
  teeth: [8, 150],
  widthModules: [2, 30],
  pressureAngle: [14.5, 25],
  webHoles: [0, 12],
  flankSegments: [2, 12],
  chamferModules: [0, 0.25],
  hubLengthWidths: [0, 1],
} as const satisfies Record<string, Range>;

/** Involute polar angle at parameter t (radius rb * sqrt(1 + t^2)). */
function involute(t: number): number {
  return t - atan(t);
}

/**
 * Involute spur gear outline (counter-clockwise): standard addendum m and dedendum
 * 1.25 m, radial flanks below the base circle, flat tip and root arcs.
 */
export function gearOutline(
  module: number,
  teeth: number,
  pressureAngle: number,
  flankSegments: number,
): Result<
  {
    points: Point2[];
    pitch: number;
    base: number;
    outer: number;
    root: number;
    /** Chord of the flat tooth tip. */
    tipLand: number;
  },
  ModelingError
> {
  const alpha = (pressureAngle * Math.PI) / 180;
  const pitch = (module * teeth) / 2;
  const base = pitch * cos(alpha);
  const outer = pitch + module;
  const root = pitch - 1.25 * module;
  const beta = Math.PI / (2 * teeth) + involute(sin(alpha) / cos(alpha));
  const tTip = Math.sqrt((outer / base) * (outer / base) - 1);
  const tRoot = root > base ? Math.sqrt((root / base) * (root / base) - 1) : 0;
  const tip = beta - involute(tTip);
  if (!(tip > 0.02 / teeth) || !(Math.PI / teeth - beta + involute(tRoot) > 0.02 / teeth)) {
    return degenerateGeometry(
      'gear teeth keep a tip land and a root gap',
      { teeth, pressureAngle, tipHalfAngle: tip },
      'raise the tooth count or lower the pressure angle',
    );
  }
  const points: Point2[] = [];
  const step = (2 * Math.PI) / teeth;
  for (let i = 0; i < teeth; i++) {
    const c = i * step;
    if (root < base) points.push(polar(root, c - beta));
    for (let k = 0; k <= flankSegments; k++) {
      const t = tRoot + ((tTip - tRoot) * k) / flankSegments;
      points.push(polar(base * Math.sqrt(1 + t * t), c - beta + involute(t)));
    }
    points.push(polar(outer, c));
    for (let k = flankSegments; k >= 0; k--) {
      const t = tRoot + ((tTip - tRoot) * k) / flankSegments;
      points.push(polar(base * Math.sqrt(1 + t * t), c + beta - involute(t)));
    }
    if (root < base) points.push(polar(root, c + beta));
    const gapStart = c + beta - (root < base ? 0 : involute(tRoot));
    const gapEnd = c + step - beta + (root < base ? 0 : involute(tRoot));
    for (let k = 1; k < 3; k++) points.push(polar(root, gapStart + ((gapEnd - gapStart) * k) / 3));
  }
  return ok({ points, pitch, base, outer, root, tipLand: 2 * outer * sin(tip) });
}

function gearHoles(
  m: number,
  bore: number,
  rim: number,
  hubLength: number,
  hubRadius: number,
  webHoles: number,
): Result<Point2[][], ModelingError> {
  // The hub overlaps the web, so the union cuts clean circles into both faces.
  const holes: Point2[][] = [circle(hubLength > 0 ? (bore / 2 + hubRadius) / 2 : bore / 2, 32)];
  if (webHoles <= 0) return ok(holes);
  const hub = Math.max(bore / 2 + Math.max(m, 0.2 * bore), hubLength > 0 ? hubRadius : 0);
  const ring = (hub + rim) / 2;
  const radius = Math.min((rim - hub) / 2 - 0.5 * m, ring * sin(Math.PI / webHoles) - 0.5 * m);
  if (!(radius >= m)) {
    return invalidArgument(
      'the web between hub and rim has room for the lightening holes',
      { webHoles, room: radius },
      'reduce webHoles or the bore, or raise the tooth count',
    );
  }
  for (let k = 0; k < webHoles; k++) {
    const a = Math.PI / webHoles + (2 * Math.PI * k) / webHoles;
    holes.push(circle(radius, 20, [ring * cos(a), ring * sin(a)]));
  }
  return ok(holes);
}

function chamferGear(
  g: ReturnType<typeof model>,
  name: string,
  chamfer: number,
  boreChamfer: number,
  hubLength: number,
): void {
  if (!(chamfer > 0)) return;
  const caps = sel.facing('+z').or(sel.facing('-z')).toEdges('touching');
  g.bevel(sel.createdBy(name, 'side').toEdges('touching').and(caps), {
    width: chamfer,
    segments: 1,
    label: `${name}-chamfer`,
  });
  // The 32 bore walls are the faces nearest the centre (caps lie at least width / 2 away).
  const boreWall = sel.near([0, 0, 0], 32);
  g.bevel(boreWall.toEdges('touching').and(caps), {
    width: boreChamfer,
    segments: 1,
    label: `${name}-bore-chamfer`,
  });
  if (hubLength > 0) {
    const ends = sel.extreme('+z').or(sel.extreme('-z')).toEdges('touching');
    g.bevel(sel.createdBy(`${name}-hub`, 'side').toEdges('touching').and(ends), {
      width: Math.min(boreChamfer, 0.15 * hubLength),
      segments: 1,
      label: `${name}-hub-chamfer`,
    });
  }
}

/**
 * Involute spur gear along +Z, centred on the origin: label `<name>` (roles `side`,
 * `hole`, `top`, `bottom`) and material slot `steel`. Tooth rims and the bore are
 * chamfered (`<name>-chamfer`, `<name>-bore-chamfer`, role `bevel`). With `hubLength`,
 * a hub (`<name>-hub`) stands out of both faces around the bore, its rims chamfered too.
 * Anchors: `center`, `hubTop`; dimensions: pitch, base, outer and root radii, `chamfer`,
 * `boreChamfer`, `hubRadius`.
 */
export function gear(options: GearOptions): Result<RecipePart, ModelingError> {
  const name = options.name ?? 'gear';
  const m = options.module;
  const pressureAngle = options.pressureAngle ?? 20;
  const flankSegments = options.flankSegments ?? 4;
  const webHoles = options.webHoles ?? 0;
  const checked = checkRanges([
    ['module', m, GEAR_RANGES.module],
    ['teeth', options.teeth, GEAR_RANGES.teeth, true],
    ['width', options.width, [m * 2, m * 30]],
    ['pressureAngle', pressureAngle, GEAR_RANGES.pressureAngle],
    ['webHoles', webHoles, GEAR_RANGES.webHoles, true],
    ['flankSegments', flankSegments, GEAR_RANGES.flankSegments, true],
    ['chamfer', options.chamfer ?? 0, [0, 0.25 * m]],
    ['hubLength', options.hubLength ?? 0, [0, options.width]],
  ]);
  if (!checked.ok) return checked;
  const outline = gearOutline(m, options.teeth, pressureAngle, flankSegments);
  if (!outline.ok) return outline;
  const { points, pitch, base, outer, root, tipLand } = outline.value;
  const rim = root - 1.25 * m;
  const bore = options.bore ?? Math.min(0.6 * pitch, rim * 1.6);
  const boreOk = inRange('bore', bore, [0.5 * m, 2 * rim]);
  if (!boreOk.ok) return boreOk;
  const hubLength = options.hubLength ?? 0;
  const web = rim - 0.5 * m;
  const hubRadius =
    (options.hubDiameter ?? Math.min(bore + 2 * Math.max(m, 0.2 * bore), 2 * (web - m))) / 2;
  if (hubLength > 0) {
    const hubOk = inRange('hubDiameter', hubRadius * 2, [bore + 2 * 0.5 * m, 2 * web]);
    if (!hubOk.ok) return hubOk;
  }
  const holes = gearHoles(m, bore, rim, hubLength, hubRadius, webHoles);
  if (!holes.ok) return holes;
  const g = model();
  g.extrudePolygon({ points, holes: holes.value, depth: options.width, label: name });
  g.translate(sel.all(), [0, 0, -options.width / 2]);
  const z = options.width / 2 + hubLength;
  if (hubLength > 0) {
    const hub = model();
    hub.extrudePolygon({
      points: circle(hubRadius, 32),
      holes: [circle(bore / 2, 32)],
      depth: 2 * z,
      label: `${name}-hub`,
    });
    hub.translate(sel.all(), [0, 0, -z]);
    g.union(hub);
  }
  const chamfer = options.chamfer ?? Math.min(0.08 * m, 0.25 * tipLand, 0.15 * options.width);
  const boreChamfer = Math.min(chamfer, 0.08 * bore, 0.15 * z);
  chamferGear(g, name, chamfer, boreChamfer, hubLength);
  g.assign(sel.all(), 'steel');
  return finishPart(
    g,
    name,
    { center: [0, 0, 0], hubTop: [0, 0, z] },
    {
      pitchRadius: pitch,
      baseRadius: base,
      outerRadius: outer,
      rootRadius: root,
      bore,
      width: options.width,
      chamfer,
      boreChamfer: chamfer > 0 ? boreChamfer : 0,
      hubRadius: hubLength > 0 ? hubRadius : 0,
    },
  );
}

export interface RackOptions extends RecipeNaming {
  /** Module m, the same as the meshing gear's (meters). */
  readonly module: number;
  readonly teeth: number;
  /** Face width along +Z, centred on z = 0 (meters). */
  readonly width: number;
  /** Body depth below the tooth roots (default 2 x module). */
  readonly height?: number;
  /** Pressure angle in degrees, the same as the meshing gear's (default 20). */
  readonly pressureAngle?: number;
  /** Thinning of every tooth at the pitch line, so a meshing gear runs clear (default 0.05 x module). */
  readonly backlash?: number;
  /** Width of the 45 degree chamfers on the tooth rims (default: as the gear recipe). */
  readonly chamfer?: number;
}

/** Declared ranges; `width`, `height`, `backlash` and `chamfer` are given in modules. */
export const RACK_RANGES = {
  module: [0.0005, 0.02],
  teeth: [2, 400],
  widthModules: [2, 30],
  heightModules: [1, 20],
  pressureAngle: [14.5, 25],
  backlashModules: [0, 0.2],
  chamferModules: [0, 0.25],
} as const satisfies Record<string, Range>;

/**
 * Involute spur rack along +X: straight flanks at the pressure angle, addendum m and
 * dedendum 1.25 m around the pitch line y = 0, tooth `k` centred at x = k * pitch
 * (pitch = pi * m), tips toward +Y, a body of `height` below the roots; label `<name>`,
 * slot `steel`, tooth rims chamfered (`<name>-chamfer`).
 *
 * Pairing with `recipes.gear` of the same module and pressure angle: put the gear centre
 * at (x, r, 0) with r = m * teeth / 2 over a tooth gap, x = (k + 1/2) * pitch, turned -90
 * degrees about Z so one of its teeth points down (-Y). Turning the gear by theta radians
 * about +Z then moves the rack by r * theta along +X. Gears with fewer than
 * `minPinionTeeth` teeth (2 / sin^2 of the pressure angle) undercut on a rack.
 * Anchors: `pitchStart`, `pitchEnd` (centres of the first and last tooth on the pitch
 * line); dimensions: `pitch`, `addendum`, `dedendum`, `length`, `height`, `backlash`,
 * `minPinionTeeth`.
 */
export function rack(options: RackOptions): Result<RecipePart, ModelingError> {
  const name = options.name ?? 'rack';
  const m = options.module;
  const pressureAngle = options.pressureAngle ?? 20;
  const height = options.height ?? 2 * m;
  const backlash = options.backlash ?? 0.05 * m;
  const checked = checkRanges([
    ['module', m, RACK_RANGES.module],
    ['teeth', options.teeth, RACK_RANGES.teeth, true],
    ['width', options.width, [m * 2, m * 30]],
    ['height', height, [m, m * 20]],
    ['pressureAngle', pressureAngle, RACK_RANGES.pressureAngle],
    ['backlash', backlash, [0, 0.2 * m]],
    ['chamfer', options.chamfer ?? 0, [0, 0.25 * m]],
  ]);
  if (!checked.ok) return checked;
  const alpha = (pressureAngle * Math.PI) / 180;
  const slope = sin(alpha) / Math.sqrt(1 - sin(alpha) * sin(alpha));
  const pitch = Math.PI * m;
  const addendum = m;
  const dedendum = 1.25 * m;
  // Half tooth width at height y above the pitch line.
  const half = (y: number) => pitch / 4 - backlash / 2 - y * slope;
  const tipLand = 2 * half(addendum);
  const end = pitch / 2;
  const bottom = -dedendum - height;
  const teeth = options.teeth;
  const points: Point2[] = [
    [-end, bottom],
    [(teeth - 1) * pitch + end, bottom],
    [(teeth - 1) * pitch + end, -dedendum],
  ];
  for (let k = teeth - 1; k >= 0; k--) {
    const x = k * pitch;
    points.push([x + half(-dedendum), -dedendum]);
    points.push([x + half(addendum), addendum]);
    points.push([x - half(addendum), addendum]);
    points.push([x - half(-dedendum), -dedendum]);
  }
  points.push([-end, -dedendum]);
  const r = model();
  r.extrudePolygon({ points, depth: options.width, label: name });
  r.translate(sel.all(), [0, 0, -options.width / 2]);
  // One cap n-gon along the whole rack has collinear root vertices that ear clipping fans
  // into slivers, which collapse once a turned rack is exported in f32. Cutting at every
  // tooth gap keeps each cap piece one pitch long.
  for (let k = 0; k + 1 < teeth; k++)
    r.bisect({ point: [(k + 0.5) * pitch, 0, 0], normal: [1, 0, 0] });
  const chamfer = options.chamfer ?? Math.min(0.08 * m, 0.25 * tipLand, 0.15 * options.width);
  if (chamfer > 0) {
    const caps = sel.facing('+z').or(sel.facing('-z')).toEdges('touching');
    const teethFaces = sel.createdBy(name, 'side').minus(sel.facing('-y'));
    r.bevel(teethFaces.toEdges('touching').and(caps), {
      width: chamfer,
      segments: 1,
      label: `${name}-chamfer`,
    });
  }
  r.assign(sel.all(), 'steel');
  return finishPart(
    r,
    name,
    { pitchStart: [0, 0, 0], pitchEnd: [(teeth - 1) * pitch, 0, 0] },
    {
      pitch,
      module: m,
      addendum,
      dedendum,
      length: teeth * pitch,
      height,
      backlash,
      chamfer,
      minPinionTeeth: Math.ceil(2 / (sin(alpha) * sin(alpha))),
    },
  );
}

/** Seat arc segments over the 2 * seatHalfAngle span; 24 keeps seat chords within ~2 um of the arc. */
const SEAT_SEGMENTS = 24;
/** ISO 606 minimum seat radius as a multiple of the roller diameter (radial clearance 0.005 d1). */
const SEAT_MIN_SHARE = 0.505;
/** Largest chord deviation of any sampled flank or tip arc, meters. */
const CHORD_TOLERANCE = 2e-6;
/** Pin radius as a share of the roller radius. */
const PIN_SHARE = 0.4;
/** Bore clearance between a pin and a roller or inner plate, as a share of the pitch. */
const BORE_CLEARANCE = 0.02;
/** Gap between an inner plate and an outer plate, as a share of the pitch. */
const PLATE_GAP = 0.05;
/** Plate end radius as a share of the pitch (plate height 0.6 pitch). */
const PLATE_END = 0.3;

export interface SprocketOptions extends RecipeNaming {
  /** Number of teeth (seats), each engaging one roller. */
  readonly teeth: number;
  /** Chain pitch, meters. */
  readonly pitch: number;
  /** Roller diameter, meters (default 0.5 pitch). */
  readonly rollerDiameter?: number;
  /** Face width along Z, meters. */
  readonly width: number;
  /** Bore diameter, meters (default 0: solid). */
  readonly bore?: number;
}

/** Declared ranges; roller and width scale with the chain pitch. */
export const SPROCKET_RANGES = {
  teeth: [6, 40],
  pitch: [0.0005, 0.1],
  rollerPitches: [0.3, 0.6],
  widthPitches: [0.2, 2],
} as const satisfies Record<string, Range>;

export interface ChainLinkOptions extends RecipeNaming {
  /** Chain pitch (pin to pin), meters. */
  readonly pitch: number;
  /** `outer` carries the pins, `inner` carries the rollers. */
  readonly kind: 'outer' | 'inner';
  /** Roller diameter, meters (default 0.5 pitch). */
  readonly rollerDiameter?: number;
  /** Link width across its pins, meters (the sprocket face sits between the inner plates). */
  readonly width: number;
  /** Plate thickness, meters (default 0.1 pitch). */
  readonly plateThickness?: number;
}

/** Declared ranges for the chain link (pitch-relative). */
export const CHAIN_LINK_RANGES = {
  pitch: [0.0005, 0.1],
  rollerPitches: [0.3, 0.6],
  widthPitches: [0.3, 2],
  plateThicknessPitches: [0.05, 0.15],
} as const satisfies Record<string, Range>;

/** Samples on an arc so that no chord strays more than CHORD_TOLERANCE from it. */
export function arcSegments(sweep: number, radius: number): number {
  const step = 2 * acos(1 - CHORD_TOLERANCE / radius);
  return Math.max(1, Math.ceil(Math.abs(sweep) / step));
}

function foldAngle(angle: number): number {
  return atan2(sin(angle), cos(angle));
}

/** Counter-clockwise turn from `from` to `to`, in [0, 2 pi). */
function ccwTurn(from: number, to: number): number {
  return (((to - from) % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
}

const pointAt = (c: Point2, r: number, angle: number): Point2 => polar(r, angle, c);

function polarAbout(c: Point2, p: Point2): number {
  return atan2(p[1] - c[1], p[0] - c[0]);
}

/** Intersections of two circles; empty when they do not meet. */
function circleCircle(c1: Point2, r1: number, c2: Point2, r2: number): Point2[] {
  const dx = c2[0] - c1[0];
  const dy = c2[1] - c1[1];
  const d = hypot2(dx, dy);
  if (d === 0 || d > r1 + r2 || d < Math.abs(r1 - r2)) return [];
  const a = (r1 * r1 - r2 * r2 + d * d) / (2 * d);
  const h = Math.sqrt(Math.max(0, r1 * r1 - a * a));
  const mx = c1[0] + (a * dx) / d;
  const my = c1[1] + (a * dy) / d;
  return [
    [mx - (h * dy) / d, my + (h * dx) / d],
    [mx + (h * dy) / d, my - (h * dx) / d],
  ];
}

interface Flank {
  /** Sampled arc from the seat tangent point (first) to the tip-circle crossing (last). */
  readonly points: Point2[];
  /** Angle from the seat's pitch direction to the tip-circle crossing, in (0, step). */
  readonly edgeAngle: number;
  /** The tip-circle crossing. */
  readonly end: Point2;
}

/**
 * One flank of a seat: a concave arc of radius `flankRadius` internally tangent to the seat circle
 * at direction `psi` (about the pitch point). Its centre lies on the far side of the seat centre,
 * at distance flankRadius - seatRadius, so the arc bends away from the roller and runs outward to
 * the tip circle on the tooth side `ccw` (the tooth after the seat in ccw order, or before it).
 * Returns undefined when the tangent point is already outside the tip circle or the first
 * crossing lies on the wrong side.
 */
function flank(
  seat: Point2,
  seatAngle: number,
  psi: number,
  seatRadius: number,
  flankRadius: number,
  tipRadius: number,
  step: number,
  ccw: boolean,
): Flank | undefined {
  const origin: Point2 = [0, 0];
  const tangent = pointAt(seat, seatRadius, psi);
  if (hypot2(tangent[0], tangent[1]) >= tipRadius) return undefined;
  const centre = pointAt(seat, flankRadius - seatRadius, psi + Math.PI);
  const gammaT = psi;
  const hits = circleCircle(centre, flankRadius, origin, tipRadius);
  let best: { sweep: number; tau: 1 | -1; end: Point2; edge: number } | undefined;
  for (const tau of [1, -1] as const) {
    let first: { sweep: number; end: Point2 } | undefined;
    for (const end of hits) {
      const gammaE = polarAbout(centre, end);
      const sweep = tau === 1 ? ccwTurn(gammaT, gammaE) : ccwTurn(gammaE, gammaT);
      if (first === undefined || sweep < first.sweep) first = { sweep, end };
    }
    if (first === undefined) continue;
    const rel = foldAngle(polarAbout(origin, first.end) - seatAngle);
    const onSide = ccw ? rel > 0 && rel < step : rel < 0 && rel > -step;
    if (!onSide) continue;
    if (best === undefined || first.sweep < best.sweep) {
      best = { sweep: first.sweep, tau, end: first.end, edge: Math.abs(rel) };
    }
  }
  if (best === undefined) return undefined;
  const n = arcSegments(best.sweep, flankRadius);
  const points: Point2[] = [];
  for (let i = 0; i <= n; i++) {
    points.push(pointAt(centre, flankRadius, gammaT + (best.tau * best.sweep * i) / n));
  }
  points[0] = tangent;
  points[n] = best.end;
  return { points, edgeAngle: best.edge, end: best.end };
}

/**
 * Sprocket about +Z with ISO 606 proportions. One seat per tooth on the pitch circle
 * (pitch diameter d = p / sin(pi / z)): the roller seat is a circle of radius 0.505 d1 (the
 * minimum of the ISO range), centred on the roller's pitch point and open over 2 * seatHalfAngle
 * (ISO seating angle 120 - 90 / z, taken as the full seat arc). Each seat side continues into a
 * flank arc of radius re (geometric mean of the ISO range 0.12 d1 (z + 2) .. 0.008 d1 (z^2 + 180))
 * externally tangent to the seat, running out to the tip circle; the tip diameter is the
 * midpoint of the ISO range d + (1 - 1.6 / z) p - d1 .. d + 1.25 p - d1. The tooth tip is the
 * tip-circle arc between neighbouring flanks, so the flanks hold a roller in its seat. Every
 * arc is sampled to CHORD_TOLERANCE; the seat uses SEAT_SEGMENTS. Returns the `hub` anchor at the
 * origin with `pitchDiameter`, `tipDiameter`, `rootDiameter`, `seatRadius`, `flankRadius` and
 * `seatHalfAngle` (degrees) as dimensions. Parts: `<name>`.
 */
export function sprocket(options: SprocketOptions): Result<RecipePart, ModelingError> {
  const name = options.name ?? 'sprocket';
  const { teeth, pitch: p, width } = options;
  const roller = options.rollerDiameter ?? 0.5 * p;
  const bore = options.bore ?? 0;
  const checked = checkRanges([
    ['teeth', teeth, SPROCKET_RANGES.teeth, true],
    ['pitch', p, SPROCKET_RANGES.pitch],
    ['rollerDiameter', roller, scaled(p, SPROCKET_RANGES.rollerPitches)],
    ['width', width, scaled(p, SPROCKET_RANGES.widthPitches)],
  ]);
  if (!checked.ok) return checked;
  const pitchRadius = p / (2 * sin(Math.PI / teeth));
  const seatRadius = SEAT_MIN_SHARE * roller;
  const tipRadius = pitchRadius + ((1 - 1.6 / teeth + 1.25) / 4) * p - roller / 2;
  const flankRadius = Math.sqrt(
    0.12 * roller * (teeth + 2) * (0.008 * roller * (teeth * teeth + 180)),
  );
  const seatHalf = (60 - 45 / teeth) * (Math.PI / 180);
  const rootRadius = pitchRadius - seatRadius;
  const bored = inRange('bore', bore, [0, 2 * rootRadius]);
  if (!bored.ok) return bored;
  const step = (2 * Math.PI) / teeth;
  const unfit = (land: string) =>
    invalidArgument(
      `tooth flanks reach the tip circle with ${land} and leave no tip between them`,
      { teeth, rollerDiameter: roller, pitch: p },
      'use fewer teeth or a smaller rollerDiameter; the flank follows the roller and tooth count',
    );
  const seats: { centre: Point2; theta: number; a: Flank; b: Flank }[] = [];
  for (let k = 0; k < teeth; k++) {
    const theta = k * step;
    const centre: Point2 = [pitchRadius * cos(theta), pitchRadius * sin(theta)];
    const inward = theta + Math.PI;
    const a = flank(
      centre,
      theta,
      inward - seatHalf,
      seatRadius,
      flankRadius,
      tipRadius,
      step,
      true,
    );
    const b = flank(
      centre,
      theta,
      inward + seatHalf,
      seatRadius,
      flankRadius,
      tipRadius,
      step,
      false,
    );
    if (a === undefined || b === undefined) return unfit('the flank out of the tip circle');
    seats.push({ centre, theta, a, b });
  }
  const land = step - (seats[0]?.a.edgeAngle ?? 0) - (seats[0]?.b.edgeAngle ?? 0);
  if (!(land > 0)) return unfit(`a land of ${(land * 180) / Math.PI} deg`);
  const outline: Point2[] = [];
  const extend = (piece: readonly Point2[]): void => {
    for (const q of piece) {
      const last = outline[outline.length - 1];
      if (last === undefined || hypot2(q[0] - last[0], q[1] - last[1]) > 1e-12) outline.push(q);
    }
  };
  const origin: Point2 = [0, 0];
  for (let k = teeth - 1; k >= 0; k--) {
    const seat = seats[k] as (typeof seats)[number];
    const prev = seats[(k - 1 + teeth) % teeth] as (typeof seats)[number];
    extend([...seat.a.points].reverse());
    const psiA = seat.theta + Math.PI - seatHalf;
    extend(arc2d(seatRadius, psiA, psiA + 2 * seatHalf, SEAT_SEGMENTS, seat.centre));
    extend(seat.b.points);
    const from = seat.b.end;
    const to = prev.a.end;
    const start = polarAbout(origin, from);
    const tip = arc2d(tipRadius, start, start - land, arcSegments(land, tipRadius));
    tip[0] = from;
    tip[tip.length - 1] = to;
    extend(tip);
  }
  return extrudedPart(
    name,
    outline,
    width,
    bore,
    { hub: [0, 0, 0] },
    {
      teeth,
      pitch: p,
      pitchDiameter: 2 * pitchRadius,
      tipDiameter: 2 * tipRadius,
      rootDiameter: 2 * rootRadius,
      seatRadius,
      flankRadius,
      seatHalfAngle: degrees(seatHalf),
      rollerDiameter: roller,
      width,
      bore,
    },
  );
}

/** Stadium plate outline along X: caps of radius `radius` centred on the pins at +-pitch / 2. */
function plateOutline(pitch: number, radius: number): Point2[] {
  const h = pitch / 2;
  return [
    ...arc2d(radius, -Math.PI / 2, Math.PI / 2, 16, [h, 0]),
    ...arc2d(radius, Math.PI / 2, (3 * Math.PI) / 2, 16, [-h, 0]),
  ];
}

/**
 * One chain link along +X with pins at +-pitch / 2. An `outer` link has two outer plates and
 * two pins (press fit in the plate holes, spanning the full width); an `inner` link has two
 * inner plates (holes clear of its pins) and two rollers between them, each roller seating on
 * its pin with bore clearance. Parts: `<name>-plate-a`, `<name>-plate-b` and, per kind,
 * `<name>-pin-a`, `<name>-pin-b` or `<name>-roller-a`, `<name>-roller-b`. Contacts list the
 * designed seats between each plate and its pins or rollers.
 */
export function chainLink(options: ChainLinkOptions): Result<RecipePart, ModelingError> {
  const name = options.name ?? `${options.kind}-link`;
  const p = options.pitch;
  const width = options.width;
  const roller = options.rollerDiameter ?? 0.5 * p;
  const t = options.plateThickness ?? 0.1 * p;
  if (options.kind !== 'outer' && options.kind !== 'inner') {
    return invalidArgument(
      "a chain link is 'outer' or 'inner'",
      { kind: options.kind },
      'choose the link kind',
    );
  }
  const checked = checkRanges([
    ['pitch', p, CHAIN_LINK_RANGES.pitch],
    ['rollerDiameter', roller, scaled(p, CHAIN_LINK_RANGES.rollerPitches)],
    ['width', width, scaled(p, CHAIN_LINK_RANGES.widthPitches)],
    ['plateThickness', t, scaled(p, CHAIN_LINK_RANGES.plateThicknessPitches)],
  ]);
  if (!checked.ok) return checked;
  const gap = PLATE_GAP * p;
  const length = width - 4 * t - 2 * gap;
  if (!(length > 0)) {
    return invalidArgument(
      'the link width holds two plates on each side of the rollers',
      { width, plateThickness: t, width_min: 4 * t + 2 * gap },
      'widen the link or thin its plates',
    );
  }
  const rollerR = roller / 2;
  const pinR = PIN_SHARE * rollerR;
  const clearance = BORE_CLEARANCE * p;
  const h = p / 2;
  const m = model();
  const piece = (label: string, at: Tuple3, build: (s: Model) => void) => {
    const s = model();
    build(s);
    s.translate(sel.all(), at);
    m.append(s.snapshot(), { tag: label });
  };
  const plate = (label: string, z: number, holeRadius: number) =>
    piece(label, [0, 0, z], (s) =>
      s.extrudePolygon({
        points: plateOutline(p, PLATE_END * p),
        holes: [circle(holeRadius, 32, [-h, 0]), circle(holeRadius, 32, [h, 0])],
        depth: t,
        label,
      }),
    );
  const contacts: { parts: [string, string]; kind: 'fit' | 'seat' }[] = [];
  if (options.kind === 'outer') {
    plate(`${name}-plate-a`, width / 2 - t, pinR);
    plate(`${name}-plate-b`, -width / 2, pinR);
    for (const [label, x] of [
      [`${name}-pin-a`, -h],
      [`${name}-pin-b`, h],
    ] as const) {
      piece(label, [x, 0, -width / 2], (s) =>
        s.extrudePolygon({ points: circle(pinR, 32), holes: [], depth: width, label }),
      );
      for (const plateName of [`${name}-plate-a`, `${name}-plate-b`]) {
        contacts.push({ parts: [plateName, label], kind: 'fit' });
      }
    }
  } else {
    plate(`${name}-plate-a`, length / 2, pinR + clearance);
    plate(`${name}-plate-b`, -length / 2 - t, pinR + clearance);
    for (const [label, x] of [
      [`${name}-roller-a`, -h],
      [`${name}-roller-b`, h],
    ] as const) {
      piece(label, [x, 0, -length / 2], (s) =>
        s.extrudePolygon({
          points: circle(rollerR, 32),
          holes: [circle(pinR + clearance, 32)],
          depth: length,
          label,
        }),
      );
      for (const plateName of [`${name}-plate-a`, `${name}-plate-b`]) {
        contacts.push({ parts: [plateName, label], kind: 'seat' });
      }
    }
  }
  const finished = finishPart(
    m,
    name,
    { pinA: [-h, 0, 0], pinB: [h, 0, 0] },
    {
      pitch: p,
      width,
      plateThickness: t,
      rollerDiameter: roller,
      pinRadius: pinR,
      rollerLength: options.kind === 'inner' ? length : 0,
    },
  );
  if (!finished.ok) return finished;
  return ok({ ...finished.value, contacts });
}

export interface ChainPlacement {
  /** Position in the loop, 0 to links - 1. */
  readonly index: number;
  /** Link centre in the sprocket frame (z = 0). */
  readonly center: Tuple3;
  /** Rotation of the link's +X axis about +Z, degrees. */
  readonly angle: number;
  /** World pin centres of this link (z = 0). */
  readonly pinA: Tuple3;
  readonly pinB: Tuple3;
}

/**
 * Placements of a closed chain of `links` links at `pitch` wrapped on a sprocket with the same
 * tooth count: pins sit on the regular polygon of circumradius pitch / (2 sin(pi / links)),
 * which is the sprocket's pitch radius. Returns placements only; the caller applies them with
 * `append` (translate and rotate) or a rig binding.
 */
export function chainPlacements(options: {
  readonly links: number;
  readonly pitch: number;
}): Result<ChainPlacement[], ModelingError> {
  const { links: n, pitch: p } = options;
  const checked = checkRanges([
    ['links', n, SPROCKET_RANGES.teeth, true],
    ['pitch', p, SPROCKET_RANGES.pitch],
  ]);
  if (!checked.ok) return checked;
  const radius = p / (2 * sin(Math.PI / n));
  const vertex = (k: number): Tuple3 => {
    const a = (2 * Math.PI * k) / n;
    return [radius * cos(a), radius * sin(a), 0];
  };
  const placements: ChainPlacement[] = [];
  for (let k = 0; k < n; k++) {
    const pinA = vertex(k);
    const pinB = vertex((k + 1) % n);
    placements.push({
      index: k,
      center: [(pinA[0] + pinB[0]) / 2, (pinA[1] + pinB[1]) / 2, 0],
      angle: degrees(atan2(pinB[1] - pinA[1], pinB[0] - pinA[0])),
      pinA,
      pinB,
    });
  }
  return ok(placements);
}

/**
 * Largest mismatch, in model units, between each link's far pin and the next link's near pin,
 * including the wrap from the last link to the first. Zero for a closed pitch polygon.
 */
export function chainClosure(placements: readonly ChainPlacement[]): number {
  let worst = 0;
  for (let k = 0; k < placements.length; k++) {
    const link = placements[k] as ChainPlacement;
    const next = placements[(k + 1) % placements.length] as ChainPlacement;
    const dx = link.pinB[0] - next.pinA[0];
    const dy = link.pinB[1] - next.pinA[1];
    worst = Math.max(worst, Math.sqrt(dx * dx + dy * dy));
  }
  return worst;
}

export interface ChainDriveOptions {
  /** Teeth on the first sprocket, at the origin. */
  readonly teethA: number;
  /** Teeth on the second sprocket, on the +X axis at the centre distance. */
  readonly teethB: number;
  /** Total link count; must have the parity of teethA so the loop closes with whole runs. */
  readonly links: number;
  readonly pitch: number;
  /** Upper pin index on A and on B (default 2 and 5, the rig-verified pair for 12 and 18 teeth). */
  readonly pinA?: number;
  readonly pinB?: number;
}

export interface ChainDriveResult {
  /** Centre distance C from sprocket A to sprocket B, model units, on +X. */
  readonly centreDistance: number;
  /** Pitch radii of sprockets A and B. */
  readonly pitchRadiusA: number;
  readonly pitchRadiusB: number;
  /** Chords of whole pitches on each of the two straight runs. */
  readonly runPitches: number;
  /** Pins in loop order; link i joins pin i to pin i+1 (cyclic). */
  readonly placements: ChainPlacement[];
}

/**
 * Two-sprocket chain drive in closed form. Sprocket A sits at the origin and sprocket B at (C, 0).
 * Pins sit on each pitch circle; a is the upper pin index on A and b on B (pin angle a * 2 pi / z).
 * Each straight run is a chord of k whole pitches between the upper pins (and the mirrored lower
 * pins), so its interior pins fall exactly one pitch apart. The link count is then
 * links = zA - 2a + 2b + 2k, which fixes k, and C is the closed form for |B - A| = k p.
 * The pins a and b are caller-chosen; the rig measured (2, 5) for 12 and 18 teeth with 40 links:
 * zero confirmed interferences and every seated roller clear of its seat. The pair round(z / 4)
 * gave 2 confirmed roller penetrations at the run ends. The runs are chords between
 * pitch points, not common tangents, so they are not tangent to the pitch circles. The standard
 * ISO centre-distance formula is approximate and is reported by the caller only for comparison.
 */
export function chainDrive(options: ChainDriveOptions): Result<ChainDriveResult, ModelingError> {
  const { teethA: zA, teethB: zB, links: n, pitch: p } = options;
  const checked = checkRanges([
    ['teethA', zA, SPROCKET_RANGES.teeth, true],
    ['teethB', zB, SPROCKET_RANGES.teeth, true],
    ['pitch', p, SPROCKET_RANGES.pitch],
  ]);
  if (!checked.ok) return checked;
  const a = options.pinA ?? 2;
  const b = options.pinB ?? 5;
  if (a < 0 || a >= zA || b < 0 || b >= zB || !Number.isInteger(a) || !Number.isInteger(b)) {
    return invalidArgument(
      'pin indices within the tooth counts',
      { pinA: a, pinB: b },
      'choose integer pinA in [0, teethA) and pinB in [0, teethB)',
    );
  }
  const twiceK = n - zA + 2 * a - 2 * b;
  const refuse = (expected: string, hint: string) =>
    invalidArgument(expected, { links: n, teethA: zA, teethB: zB }, hint);
  if (twiceK % 2 !== 0 || twiceK / 2 < 1) {
    return refuse(
      'a link count with the parity of teethA and at least zA - 2a + 2b + 2',
      'choose links = teethA + 2 k - 2a + 2b for a whole run count k >= 1',
    );
  }
  const k = twiceK / 2;
  const RA = p / (2 * sin(Math.PI / zA));
  const RB = p / (2 * sin(Math.PI / zB));
  const thetaA = (2 * Math.PI * a) / zA;
  const thetaB = (2 * Math.PI * b) / zB;
  const dy = RB * sin(thetaB) - RA * sin(thetaA);
  const kp = k * p;
  const rootSq = kp * kp - dy * dy;
  if (!(rootSq > 0)) {
    return refuse(
      'a run chord of k pitches that spans the two pitch circles',
      'choose other teeth or links',
    );
  }
  const C = Math.sqrt(rootSq) - (RB * cos(thetaB) - RA * cos(thetaA));
  if (!(C > RA + RB)) {
    return refuse(
      'sprockets whose pitch circles do not overlap the run',
      'choose other teeth or links',
    );
  }
  const onA = (angle: number): Point2 => [RA * cos(angle), RA * sin(angle)];
  const onB = (angle: number): Point2 => [C + RB * cos(angle), RB * sin(angle)];
  const run = (from: Point2, to: Point2): Point2[] => {
    const span = hypot2(to[0] - from[0], to[1] - from[1]);
    const ux = (to[0] - from[0]) / span;
    const uy = (to[1] - from[1]) / span;
    const out: Point2[] = [];
    for (let i = 1; i < k; i++) out.push([from[0] + i * p * ux, from[1] + i * p * uy]);
    return out;
  };
  const sA = (2 * Math.PI) / zA;
  const sB = (2 * Math.PI) / zB;
  const upperA = onA(thetaA);
  const lowerA = onA(-thetaA);
  const upperB = onB(thetaB);
  const lowerB = onB(-thetaB);
  // Loop order: A upper -> upper run -> B upper -> B wrap (through 0) -> B lower -> lower run
  // -> A lower -> A wrap (through pi) -> A upper.
  const pins: Point2[] = [upperA, ...run(upperA, upperB), upperB];
  for (let j = 1; j < 2 * b; j++) pins.push(onB(thetaB - j * sB));
  pins.push(lowerB);
  pushAll(pins, run(lowerB, lowerA));
  pins.push(lowerA);
  for (let j = 1; j < zA - 2 * a; j++) pins.push(onA(-thetaA - j * sA));
  if (pins.length !== n) {
    return refuse(
      'a closed loop whose pin count equals links',
      'the pin walk disagrees with the link count',
    );
  }
  const placements: ChainPlacement[] = pins.map((pinA, i) => {
    const pinB = pins[(i + 1) % pins.length] as Point2;
    const v = [pinB[0] - pinA[0], pinB[1] - pinA[1]] as const;
    return {
      index: i,
      center: [(pinA[0] + pinB[0]) / 2, (pinA[1] + pinB[1]) / 2, 0],
      angle: degrees(atan2(v[1], v[0])),
      pinA: [pinA[0], pinA[1], 0],
      pinB: [pinB[0], pinB[1], 0],
    };
  });
  return ok({
    centreDistance: C,
    pitchRadiusA: RA,
    pitchRadiusB: RB,
    runPitches: k,
    placements,
  });
}

const TWO_PI = 2 * Math.PI;
/** Profile samples over one turn of the cam. */
const SAMPLES = 360;

export interface CamOptions extends RecipeNaming {
  /** Base circle (pitch curve) radius, meters. */
  readonly baseRadius: number;
  /** Follower lift, meters. */
  readonly lift: number;
  /** Duration of each rise and of each return, as a share of the cycle (dwells fill the rest). */
  readonly motionShare: number;
  /** Face width along Z, meters. */
  readonly width: number;
  /** `flat` pushes a flat face; `roller` runs a translating roller on the pitch curve. */
  readonly follower: 'flat' | 'roller';
  /** Roller radius, meters (required for a roller follower). */
  readonly rollerRadius?: number;
  /** Largest pressure angle, degrees (default 30). */
  readonly maxPressureAngle?: number;
  /** Bore diameter, meters (default 0: solid). */
  readonly bore?: number;
}

/** Declared ranges. Motion share is bounded so the rise and return never overlap a dwell. */
export const CAM_RANGES = {
  baseRadius: [0.005, 0.2],
  lift: [0.0005, 0.1],
  motionShare: [0.2, 0.45],
  width: [0.0005, 0.2],
  rollerRadius: [0.0001, 0.05],
  maxPressureAngle: [10, 45],
} as const satisfies Record<string, Range>;

/**
 * Cycloidal rise-dwell-return-dwell lift law at cycle phase `t` in [0, 1). `s` is the lift
 * fraction in [0, 1], `v` is ds/dt and `a` is d2s/dt2 in phase units. Rise over [0, d), dwell
 * at the top to 1/2, return over [1/2, 1/2 + d), dwell at the base after that. Velocity and
 * acceleration vanish at every segment end, so the profile has no impulsive jumps.
 */
export function cycloidal(t: number, motionShare: number): { s: number; v: number; a: number } {
  const d = motionShare;
  if (t < d) {
    const u = t / d;
    return {
      s: u - sin(TWO_PI * u) / TWO_PI,
      v: (1 - cos(TWO_PI * u)) / d,
      a: (TWO_PI * sin(TWO_PI * u)) / (d * d),
    };
  }
  if (t < 0.5) return { s: 1, v: 0, a: 0 };
  if (t < 0.5 + d) {
    const u = (t - 0.5) / d;
    return {
      s: 1 - (u - sin(TWO_PI * u) / TWO_PI),
      v: -(1 - cos(TWO_PI * u)) / d,
      a: (-TWO_PI * sin(TWO_PI * u)) / (d * d),
    };
  }
  return { s: 0, v: 0, a: 0 };
}

/** Radians-based derivatives of the lift at cam angle `theta` (radians). */
function lawAt(theta: number, motionShare: number, lift: number) {
  const t = theta / TWO_PI;
  const law = cycloidal(t, motionShare);
  return {
    s: lift * law.s,
    d1: (lift * law.v) / TWO_PI,
    d2: (lift * law.a) / (TWO_PI * TWO_PI),
  };
}

/**
 * Derived facts of a cam, from the lift law alone: the largest pressure angle (radians) and the
 * smallest radius of curvature of the cam profile (meters). Roller: pitch-curve radius of
 * curvature less the roller radius; flat: the face contact radius `r + s''`.
 */
function derive(options: CamOptions) {
  const { baseRadius: rb, lift, motionShare, follower } = options;
  const rr = options.rollerRadius ?? 0;
  let maxPressure = 0;
  let minCurvature = Number.POSITIVE_INFINITY;
  for (let k = 0; k < SAMPLES; k++) {
    const theta = (TWO_PI * k) / SAMPLES;
    const { s, d1, d2 } = lawAt(theta, motionShare, lift);
    const r = rb + s;
    if (follower === 'roller') {
      maxPressure = Math.max(maxPressure, atan(Math.abs(d1) / r));
      const radiusSq = r * r + d1 * d1;
      const numerator = radiusSq * Math.sqrt(radiusSq);
      const denominator = r * r + 2 * d1 * d1 - r * d2;
      const rhoPitch = numerator / denominator;
      minCurvature = Math.min(minCurvature, rhoPitch - rr);
    } else {
      minCurvature = Math.min(minCurvature, r + d2);
    }
  }
  return { maxPressure, minCurvature };
}

/** Cam profile points, counter-clockwise, with the follower's contact geometry applied. */
function profile(options: CamOptions): Point2[] {
  const { baseRadius: rb, lift, motionShare, follower } = options;
  const rr = options.rollerRadius ?? 0;
  const points: Point2[] = [];
  for (let k = 0; k < SAMPLES; k++) {
    const theta = (TWO_PI * k) / SAMPLES;
    const c = cos(theta);
    const sn = sin(theta);
    const { s, d1 } = lawAt(theta, motionShare, lift);
    const r = rb + s;
    if (follower === 'roller') {
      const tx = d1 * c - r * sn;
      const ty = d1 * sn + r * c;
      const len = Math.sqrt(tx * tx + ty * ty);
      points.push([r * c - (rr * ty) / len, r * sn + (rr * tx) / len]);
    } else {
      points.push([r * c - d1 * sn, r * sn + d1 * c]);
    }
  }
  return signedArea(points) < 0 ? points.reverse() : points;
}

/**
 * A translating cam about +Z. Its profile is sampled from a cycloidal rise-dwell-return-dwell
 * law: a flat-faced follower contacts it at `(r cos - s' sin, r sin + s' cos)`, and a roller of
 * `rollerRadius` runs on the pitch curve at `r = baseRadius + s`, with the profile offset inward
 * along the pitch normal. The lift law is closed-form, so the pressure angle and radius of
 * curvature are derived analytically, not measured from the mesh.
 *
 * Rejected with `model-invalid-argument` (detail names the limit): a roller follower without
 * `rollerRadius`, a roller that undercuts the profile (`minCurvature <= 0`), and a pressure
 * angle above `maxPressureAngle`. Dimensions: `baseRadius`, `lift`, `maxLift`, `motionShare`,
 * `maxPressureAngle` (degrees), `minCurvature`, `rollerRadius`, `width`, `bore`. Anchor
 * `hub` at the origin. Parts: `<name>`.
 */
export function cam(options: CamOptions): Result<RecipePart, ModelingError> {
  const name = options.name ?? 'cam';
  const { baseRadius, lift, motionShare, width, follower } = options;
  const bore = options.bore ?? 0;
  const maxPressureDeg = options.maxPressureAngle ?? 30;
  const checked = checkRanges([
    ['baseRadius', baseRadius, CAM_RANGES.baseRadius],
    ['lift', lift, CAM_RANGES.lift],
    ['motionShare', motionShare, CAM_RANGES.motionShare],
    ['width', width, CAM_RANGES.width],
    ['maxPressureAngle', maxPressureDeg, CAM_RANGES.maxPressureAngle],
  ]);
  if (!checked.ok) return checked;
  if (follower !== 'flat' && follower !== 'roller') {
    return invalidArgument(
      "a cam follower is 'flat' or 'roller'",
      { follower },
      'choose the follower kind',
    );
  }
  if (follower === 'roller') {
    if (options.rollerRadius === undefined) {
      return invalidArgument(
        'a roller follower needs rollerRadius',
        { follower },
        'pass the roller radius',
      );
    }
    const rolled = inRange('rollerRadius', options.rollerRadius, CAM_RANGES.rollerRadius);
    if (!rolled.ok) return rolled;
  }
  const { maxPressure, minCurvature } = derive({ ...options, follower });
  if (!(minCurvature > 0)) {
    return invalidArgument(
      follower === 'roller'
        ? 'the roller undercuts the cam profile'
        : 'the flat face loses contact on the cam profile',
      { minCurvature, rollerRadius: options.rollerRadius ?? 0, baseRadius, lift },
      follower === 'roller'
        ? 'use a smaller roller or a larger base circle'
        : 'use a larger base circle or a shorter lift',
    );
  }
  const pressureDeg = degrees(maxPressure);
  if (follower === 'roller' && pressureDeg > maxPressureDeg) {
    return invalidArgument(
      'the pressure angle exceeds maxPressureAngle',
      { pressureAngle: pressureDeg, maxPressureAngle: maxPressureDeg },
      'lengthen the motion share or enlarge the base circle',
    );
  }
  const outline = profile({ ...options, follower });
  const reach = minOf(outline.map((p) => hypot2(p[0], p[1])));
  if (bore > 0 && !(bore / 2 < reach)) {
    return invalidArgument(
      'the bore reaches the cam profile',
      { bore, minProfileRadius: reach },
      'reduce the bore',
    );
  }
  return extrudedPart(
    name,
    outline,
    width,
    bore,
    { hub: [0, 0, 0] },
    {
      baseRadius,
      lift,
      maxLift: lift,
      motionShare,
      maxPressureAngle: pressureDeg,
      minCurvature,
      rollerRadius: options.rollerRadius ?? 0,
      width,
      bore,
    },
  );
}

export interface CamFollowerGuideOptions extends RecipeNaming {
  /** Base circle radius of the cam the roller runs on, meters. */
  readonly baseRadius: number;
  /** Follower lift, meters. */
  readonly lift: number;
  /** Roller radius, meters. */
  readonly rollerRadius: number;
  /** Stem radius, meters. */
  readonly stemRadius: number;
  /** Radial clearance between the stem and the guide bore, meters. */
  readonly clearance: number;
  /** Stem length from the roller's outer edge along +X, meters. */
  readonly stemLength: number;
  /** Cam-side face of the guide block along X, meters. */
  readonly guideStart: number;
  /** Guide block length along X, meters. */
  readonly guideLength: number;
  /** Guide block half width across the follower axis, meters. */
  readonly guideHalfWidth: number;
}

/** Declared ranges for the follower guide, meters. */
export const CAM_GUIDE_RANGES = {
  stemRadius: [0.0005, 0.02],
  clearance: [0.00001, 0.001],
} as const satisfies Record<string, Range>;

/**
 * Follower stem sliding in a fixed guide block, both on the follower axis (+X). The stem is
 * bound to the follower joint with its roller; the guide is fixed to the frame. The bore radius
 * is `stemRadius + clearance`, so the stem is held on the axis with a radial clearance of
 * `clearance`, declared as a fit band. `stopMargin` is the gap between the roller's outer edge at
 * max lift and the guide's cam-side face (negative means the roller runs into the guide). Parts:
 * `<name>-stem` and `<name>-guide`. Dimensions include `clearance`, `boreRadius`, `stemLength`,
 * `stopMargin` and `engagedAtMaxLift` (stem length still inside the guide at max lift, meters).
 * Refused with `model-invalid-argument`: a guide too narrow for its bore, and a stem that does not
 * reach the guide at rest. A roller that runs into the guide is not refused: the rig reports it
 * as confirmed interference, which is the design check.
 */
export function camFollowerGuide(
  options: CamFollowerGuideOptions,
): Result<RecipePart, ModelingError> {
  const name = options.name ?? 'cam-follower';
  const { baseRadius: rb, lift, rollerRadius: rr, stemRadius: rs, clearance: c } = options;
  const { stemLength: stem, guideStart: gs, guideLength: gl, guideHalfWidth: h } = options;
  const checked = checkRanges([
    ['stemRadius', rs, CAM_GUIDE_RANGES.stemRadius],
    ['clearance', c, CAM_GUIDE_RANGES.clearance],
  ]);
  if (!checked.ok) return checked;
  if (!(h > rs + c)) {
    return invalidArgument(
      'the guide block is too narrow for the stem bore',
      { guideHalfWidth: h, boreRadius: rs + c },
      'widen the guide block',
    );
  }
  if (!(rb + rr + stem > gs)) {
    return invalidArgument(
      'the stem does not reach the guide at rest',
      { stemLength: stem, guideStart: gs, rollerOuterEdge: rb + rr },
      'lengthen the stem',
    );
  }
  const bore = rs + c;
  const m = model();
  // Built along +Z and turned onto +X: z maps to x under a +90 deg turn about Y.
  const piece = (label: string, at: Tuple3, build: (s: Model) => void) => {
    const s = model();
    build(s);
    s.rotate(sel.all(), 'y', 90);
    s.translate(sel.all(), at);
    m.append(s.snapshot(), { tag: label });
  };
  // The stem leaves the roller's outer edge on the follower axis, so it does not overlap the roller.
  piece(`${name}-stem`, [rb + rr, 0, 0], (s) =>
    s.extrudePolygon({ points: circle(rs, 32), holes: [], depth: stem, label: `${name}-stem` }),
  );
  piece(`${name}-guide`, [gs, 0, 0], (s) =>
    s.extrudePolygon({
      points: [
        [-h, -h],
        [h, -h],
        [h, h],
        [-h, h],
      ],
      holes: [circle(bore, 32)],
      depth: gl,
      label: `${name}-guide`,
    }),
  );
  const stemTail = rb + rr + lift + stem;
  const engagedAtMaxLift = Math.max(0, Math.min(stemTail, gs + gl) - Math.max(rb + rr + lift, gs));
  const finished = finishPart(
    m,
    name,
    { hub: [rb, 0, 0] },
    {
      baseRadius: rb,
      lift,
      rollerRadius: rr,
      stemRadius: rs,
      boreRadius: bore,
      clearance: c,
      stemLength: stem,
      stopMargin: gs - (rb + lift + rr),
      engagedAtMaxLift,
    },
  );
  if (!finished.ok) return finished;
  return ok({
    ...finished.value,
    contacts: [{ parts: [`${name}-guide`, `${name}-stem`], kind: 'fit', gap: [c * 0.9, c * 1.1] }],
  });
}
