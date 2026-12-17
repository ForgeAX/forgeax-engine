import { err, ok, type Result } from '@forgeax/engine-types';
import { pushAll } from '../arrays';
import { cos, hypot3, sin } from '../dmath';
import type { ModelingError } from '../errors';
import { cross, dot, length, sub, type Tuple3 } from '../geom';
import { type Model, model } from '../model';
import type { Point2 } from '../primitives';
import { type FaceSelector, sel } from '../selectors';
import { specOf, type ThreadGeometry, threadRadii, threadReach, threadSweep } from '../threads';
import {
  checkRanges,
  circle,
  finishPart,
  inRange,
  type Range,
  type RecipeNaming,
  type RecipePart,
  revolveCircle,
} from './common';

/** Hex head and nut dimensions (mm) by ISO metric coarse size; thread diameter and pitch come from `threads`. */
export const METRIC_SIZES = {
  M3: { s: 5.5, k: 2, m: 2.4 },
  M4: { s: 7, k: 2.8, m: 3.2 },
  M5: { s: 8, k: 3.5, m: 4.7 },
  M6: { s: 10, k: 4, m: 5.2 },
  M8: { s: 13, k: 5.3, m: 6.8 },
  M10: { s: 16, k: 6.4, m: 8.4 },
  M12: { s: 18, k: 7.5, m: 10.8 },
  M16: { s: 24, k: 10, m: 14.8 },
  M20: { s: 30, k: 12.5, m: 18 },
  M24: { s: 36, k: 15, m: 21.5 },
} as const;

export type MetricSize = keyof typeof METRIC_SIZES;

/** Fastener sizes in meters. */
export function metric(size: MetricSize): {
  readonly d: number;
  readonly pitch: number;
  readonly s: number;
  readonly k: number;
  readonly m: number;
} {
  const row = METRIC_SIZES[size];
  const thread = specOf(size);
  return {
    d: thread.major,
    pitch: thread.pitch,
    s: row.s / 1000,
    k: row.k / 1000,
    m: row.m / 1000,
  };
}

export interface HexBoltOptions extends RecipeNaming {
  readonly size: MetricSize;
  /** Shank length under the head (meters). */
  readonly length: number;
  /** Thread length from the tip (default ISO 4014: 2d + 6 mm, at most the shank). */
  readonly thread?: number;
  /** Segments around the shank (default 24). */
  readonly segments?: number;
  /**
   * 'cosmetic' (default) draws V rings; 'modeled' sweeps a real helical ridge on a root-diameter
   * shank. A modeled bolt fits a modeled tapped hole of the same size and segments with the thread
   * phase `360 y / pitch` degrees about Y at the seat height `y` above the hole's face (rotate the
   * bolt by it unless the seat sits a whole number of pitches above the face).
   */
  readonly threadGeometry?: ThreadGeometry;
}

export const HEX_BOLT_RANGES = {
  lengthDiameters: [1.5, 20],
  segments: [12, 48],
} as const satisfies Record<string, Range>;

/** Radius of a clearance hole that an N-gon of radius `r` passes without touching. */
export function clearanceRadius(r: number, segments: number, clearance = 0.04): number {
  return (r / cos(Math.PI / segments)) * (1 + clearance);
}

function hexagon(acrossFlats: number): Point2[] {
  return circle(acrossFlats / Math.sqrt(3), 6, [0, 0], Math.PI / 6);
}

/** Hex prism with a round hole, stood up along +Y from y = 0 to y = height. */
function hexPrism(
  m: Model,
  s: number,
  hole: number,
  height: number,
  segments: number,
  label: string,
) {
  m.extrudePolygon({
    points: hexagon(s),
    holes: [revolveCircle(hole, segments)],
    depth: height,
    label,
  });
  m.rotate(sel.createdBy(label), 'x', -90);
}

function chamferRim(m: Model, faces: FaceSelector, width: number, label: string): void {
  m.bevel(faces.boundary().minus(sel.edges.meshBoundary()), { width, segments: 1, label });
}

/**
 * ISO 4014-style hex bolt along -Y: the hex head (label `<name>-head`) sits on
 * y = 0..k with a chamfered top, the shank (`<name>-shank`) runs to the chamfered tip
 * at y = -length and carries cosmetic V thread rings (`<name>-thread`). Head and
 * shank are one closed solid; slot `steel`. Anchors: `head`, `seat`, `tip`.
 */
export function hexBolt(options: HexBoltOptions): Result<RecipePart, ModelingError> {
  const name = options.name ?? 'bolt';
  const size = METRIC_SIZES[options.size] === undefined ? undefined : metric(options.size);
  const segments = options.segments ?? 24;
  const checked = checkRanges([
    ['size', size === undefined ? Number.NaN : size.d, [0.003, 0.024]],
    ['segments', segments, HEX_BOLT_RANGES.segments, true],
  ]);
  if (!checked.ok || size === undefined) return checked as Result<never, ModelingError>;
  const { d, pitch, s, k } = size;
  const lengthOk = inRange('length', options.length, [1.5 * d, 20 * d]);
  if (!lengthOk.ok) return lengthOk;
  const length = options.length;
  const tipChamfer = 0.08 * d;
  const thread = options.thread ?? Math.min(length - tipChamfer, 2 * d + 0.006);
  const threadOk = inRange('thread', thread, [0, length - tipChamfer]);
  if (!threadOk.ok) return threadOk;
  const head = `${name}-head`;
  const shank = `${name}-shank`;
  const modeled = options.threadGeometry === 'modeled';
  const spec = specOf(options.size);
  const m = model(modeled ? { tolerance: pitch * 1e-6 } : {});
  hexPrism(m, s, d / 2, k, segments, head);
  m.delete(sel.createdBy(head, 'hole'));
  m.fillHoles(sel.createdBy(head, 'top').boundary().and(sel.edges.meshBoundary()), { label: head });
  const top = sel.createdBy(head, 'top').or(sel.createdBy(head, 'cap'));
  m.dissolve(top.toEdges('contained').minus(top.boundary()));
  chamferRim(m, sel.createdBy(head).and(sel.facing('+y')), 0.05 * s, `${name}-chamfer`);
  const root = threadRadii(spec, segments).root;
  const runout = -length + thread;
  m.revolve({
    points: modeled
      ? [
          [0, -length],
          [root - tipChamfer, -length],
          [root, -length + tipChamfer],
          [root, runout],
          [d / 2, runout],
          [d / 2, 0],
        ]
      : [
          [0, -length],
          [d / 2 - tipChamfer, -length],
          [d / 2, -length + tipChamfer],
          [d / 2, 0],
        ],
    segments,
    label: shank,
  });
  m.weld({ distance: d * 1e-6 });
  const rings = modeled ? 0 : Math.floor(thread / pitch);
  if (modeled) {
    const lip = threadReach(spec, segments, 'ridge');
    const from = -length + tipChamfer + lip + 0.1 * pitch;
    const ridge = model({ tolerance: pitch * 1e-6 });
    ridge.sweep({
      ...threadSweep(spec, 'ridge', from, runout - lip, segments),
      label: 'ridge',
    });
    if (ridge.poisoned !== undefined) return err(ridge.poisoned);
    m.union(ridge, { label: `${name}-thread` });
    if (m.poisoned !== undefined) return err(m.poisoned);
  }
  for (let i = 0; i < rings; i++) {
    m.panelLine(
      {
        faces: sel.createdBy(shank, 'side'),
        point: [0, -length + tipChamfer + pitch * (i + 0.5), 0],
        normal: [0, 1, 0],
      },
      { width: 0.85 * pitch, depth: 0.3 * pitch, profile: 'v', label: `${name}-thread` },
    );
  }
  m.assign(sel.all(), 'steel');
  return finishPart(
    m,
    name,
    { head: [0, k, 0], seat: [0, 0, 0], tip: [0, -length, 0] },
    { d, pitch, acrossFlats: s, headHeight: k, length, thread: rings * pitch },
  );
}

export interface HexNutOptions extends RecipeNaming {
  readonly size: MetricSize;
  /** Segments around the hole (default 24, matching the bolt). */
  readonly segments?: number;
}

/**
 * ISO 4032-style hex nut along +Y from y = 0 to its height, both hex rims chamfered
 * (labels `<name>`, `<name>-chamfer`, slot `steel`); its hole clears a bolt of the
 * same size and segment count. Anchors: `bottom`, `top`.
 */
export function hexNut(options: HexNutOptions): Result<RecipePart, ModelingError> {
  const name = options.name ?? 'nut';
  const size = METRIC_SIZES[options.size] === undefined ? undefined : metric(options.size);
  const segments = options.segments ?? 24;
  const checked = checkRanges([
    ['size', size === undefined ? Number.NaN : size.d, [0.003, 0.024]],
    ['segments', segments, HEX_BOLT_RANGES.segments, true],
  ]);
  if (!checked.ok || size === undefined) return checked as Result<never, ModelingError>;
  const m = model();
  hexPrism(m, size.s, clearanceRadius(size.d / 2, segments, 0.01), size.m, segments, name);
  chamferRim(m, sel.createdBy(name, 'side'), 0.05 * size.s, `${name}-chamfer`);
  m.assign(sel.all(), 'steel');
  return finishPart(
    m,
    name,
    { bottom: [0, 0, 0], top: [0, size.m, 0] },
    { d: size.d, acrossFlats: size.s, height: size.m },
  );
}

export interface WasherOptions extends RecipeNaming {
  readonly size: MetricSize;
  readonly segments?: number;
}

/** ISO 7089-style plain washer along +Y from y = 0 (label `<name>`, slot `steel`). */
export function washer(options: WasherOptions): Result<RecipePart, ModelingError> {
  const name = options.name ?? 'washer';
  const size = METRIC_SIZES[options.size] === undefined ? undefined : metric(options.size);
  const segments = options.segments ?? 24;
  const checked = checkRanges([
    ['size', size === undefined ? Number.NaN : size.d, [0.003, 0.024]],
    ['segments', segments, HEX_BOLT_RANGES.segments, true],
  ]);
  if (!checked.ok || size === undefined) return checked as Result<never, ModelingError>;
  const inner = clearanceRadius(size.d / 2, segments, 0.04);
  const outer = size.d;
  const h = Math.max(0.0005, 0.2 * size.d);
  const m = model();
  m.revolve({
    points: [
      [inner, 0],
      [outer, 0],
      [outer, h],
      [inner, h],
      [inner, 0],
    ],
    segments,
    label: name,
  });
  m.assign(sel.all(), 'steel');
  return finishPart(m, name, { bottom: [0, 0, 0], top: [0, h, 0] }, { inner, outer, thickness: h });
}

export interface CoilSpringOptions extends RecipeNaming {
  /** Mean coil radius (meters), to the wire centre. */
  readonly radius: number;
  /** Wire diameter. */
  readonly wire: number;
  /** Axial advance per turn. */
  readonly pitch: number;
  readonly turns: number;
  /** Segments per turn (default 16). */
  readonly segments?: number;
  /** Segments around the wire (default 8). */
  readonly wireSegments?: number;
}

/** Declared ranges; `wire` is a fraction of the coil radius and `pitch` a multiple of the wire. */
export const COIL_SPRING_RANGES = {
  radius: [0.002, 0.5],
  wireRadii: [0.05, 0.4],
  pitchWires: [1.15, 6],
  turns: [0.5, 20],
  segments: [8, 24],
  wireSegments: [6, 12],
} as const satisfies Record<string, Range>;

/** Unit tangent of the helix (R cos t, p t / 2 pi, -R sin t) at angle t. */
function tangent(radius: number, pitch: number, t: number): Tuple3 {
  const x = -radius * sin(t);
  const y = pitch / (2 * Math.PI);
  const z = -radius * cos(t);
  const l = hypot3(x, y, z);
  return [x / l, y / l, z / l];
}

/**
 * Helical compression spring about +Y from the origin, built only from ordinary
 * operations: the wire section is extruded a little and screwed (rotated about +Y and
 * raised) to the next station, so every station is the same section moved along the
 * helix. Where the screwed wire quads twist beyond the tolerance they are split into
 * triangles. Label `<name>` (roles `side`, `top`, `cap`), slot `spring`.
 * Anchors: `bottom`, `top` (axis points); dimensions: `freeLength`.
 */
export function coilSpring(options: CoilSpringOptions): Result<RecipePart, ModelingError> {
  const name = options.name ?? 'spring';
  const { radius, wire, pitch, turns } = options;
  const segments = options.segments ?? 16;
  const wireSegments = options.wireSegments ?? 8;
  const checked = checkRanges([
    ['radius', radius, COIL_SPRING_RANGES.radius],
    ['wire', wire, [radius * 0.05, radius * 0.4]],
    ['pitch', pitch, [wire * 1.15, wire * 6]],
    ['turns', turns, COIL_SPRING_RANGES.turns],
    ['segments', segments, COIL_SPRING_RANGES.segments, true],
    ['wireSegments', wireSegments, COIL_SPRING_RANGES.wireSegments, true],
  ]);
  if (!checked.ok) return checked;
  const stations = Math.max(1, Math.round(turns * segments));
  const step = (2 * Math.PI * turns) / stations;
  const rise = (pitch * turns) / stations;
  const t0 = tangent(radius, pitch, 0);
  const u: Tuple3 = [1, 0, 0];
  const w: Tuple3 = [
    t0[1] * u[2] - t0[2] * u[1],
    t0[2] * u[0] - t0[0] * u[2],
    t0[0] * u[1] - t0[1] * u[0],
  ];
  const r = wire / 2;
  const section = Array.from({ length: wireSegments }, (_, i) => {
    const a = (2 * Math.PI * i) / wireSegments;
    const c = r * cos(a);
    const s = r * sin(a);
    return [radius + c * u[0] + s * w[0], c * u[1] + s * w[1], c * u[2] + s * w[2]] as Tuple3;
  });
  const m = model();
  m.polygon({ points: section, label: name });
  const lead = wire * 0.01;
  for (let k = 1; k <= stations; k++) {
    const end = sel.createdBy(name, k === 1 ? 'face' : 'top');
    m.extrude(end, { distance: lead, region: 'merged', label: name });
    m.rotate(sel.createdBy(name, 'top'), 'y', (step * 180) / Math.PI);
    const tk = tangent(radius, pitch, k * step);
    m.translate(sel.createdBy(name, 'top'), [-lead * tk[0], rise - lead * tk[1], -lead * tk[2]]);
  }
  m.fillHoles(sel.edges.meshBoundary(), { label: name });
  // Every wire quad is the same quad screwed along the helix: one twist test covers all.
  const a = section[0] as Tuple3;
  const b = section[1] as Tuple3;
  const screw = (p: Tuple3): Tuple3 => [
    p[0] * cos(step) + p[2] * sin(step),
    p[1] + rise,
    -p[0] * sin(step) + p[2] * cos(step),
  ];
  const sa = screw(a);
  const n = cross(sub(b, a), sub(sa, a));
  const twist = Math.abs(dot(sub(screw(b), a), n)) / length(n);
  if (twist > m.tolerance * 5) m.triangulate(sel.createdBy(name, 'side'));
  m.assign(sel.all(), 'spring');
  return finishPart(
    m,
    name,
    { bottom: [0, -r, 0], top: [0, pitch * turns + r, 0] },
    { freeLength: pitch * turns + wire, stations },
  );
}

export interface HydraulicCylinderOptions extends RecipeNaming {
  /** Bore (piston) diameter (meters). */
  readonly bore: number;
  /** Piston rod diameter. */
  readonly rod: number;
  readonly stroke: number;
  /** Rod extension as a fraction of the stroke (default 0.5). */
  readonly extension?: number;
  /** Eye pin diameter (default: 0.85 x the eye radius). */
  readonly pin?: number;
  /** Segments around the axis (default 32). */
  readonly segments?: number;
}

/** Declared ranges; `rod` and `stroke` are given as multiples of the bore. */
export const HYDRAULIC_CYLINDER_RANGES = {
  bore: [0.01, 0.3],
  rodBores: [0.3, 0.7],
  strokeBores: [1, 20],
  extension: [0, 1],
  segments: [12, 64],
} as const satisfies Record<string, Range>;

/** A clevis eye in the XY plane: a lug from y = 0 down to a round end around (0, -radius). */
export function appendEye(
  m: Model,
  options: {
    readonly radius: number;
    readonly hole: number;
    readonly thickness: number;
    readonly label: string;
    readonly up?: boolean;
  },
): void {
  const { radius: a } = options;
  const outline: Point2[] = [
    [a, 0],
    [-a, 0],
  ];
  const arc = circle(a, 16, [0, -a], Math.PI);
  pushAll(
    outline,
    arc.slice(0, 9).map(([x, y]) => [x, y] as Point2),
  );
  m.extrudePolygon({
    points: outline,
    holes: [circle(options.hole / 2, 20, [0, -a])],
    depth: options.thickness,
    label: options.label,
  });
  m.translate(sel.createdBy(options.label), [0, 0, -options.thickness / 2]);
  if (options.up === true) m.rotate(sel.createdBy(options.label), 'z', 180);
}

/**
 * Double-acting hydraulic cylinder along +Y: a barrel closed at y = 0 with a gland
 * at the top (label `<name>-barrel`, slot `paint`), a piston with its rod at the
 * given extension (`<name>-rod`, `chrome`), clevis eyes with pin holes along Z at
 * both ends (`<name>-eye`, `<name>-rod-eye`, `steel`); the barrel profile carries a
 * V seam groove at the gland.
 * Anchors: `baseEye`, `rodEye` (pin axes); dimensions: `pinToPin`, `barrelLength`.
 */
export function hydraulicCylinder(
  options: HydraulicCylinderOptions,
): Result<RecipePart, ModelingError> {
  const name = options.name ?? 'cylinder';
  const { bore, rod, stroke } = options;
  const extension = options.extension ?? 0.5;
  const segments = options.segments ?? 32;
  const checked = checkRanges([
    ['bore', bore, HYDRAULIC_CYLINDER_RANGES.bore],
    ['rod', rod, [bore * 0.3, bore * 0.7]],
    ['stroke', stroke, [bore, bore * 20]],
    ['extension', extension, HYDRAULIC_CYLINDER_RANGES.extension],
    ['segments', segments, HYDRAULIC_CYLINDER_RANGES.segments, true],
  ]);
  if (!checked.ok) return checked;
  const wall = 0.12 * bore;
  const outer = bore / 2 + wall;
  const chamfer = 0.03 * bore;
  const cap = 0.25 * bore;
  const gland = 0.5 * bore;
  const pistonLength = 0.4 * bore;
  const end = 0.02 * bore;
  const length = cap + end + stroke + pistonLength + end + gland;
  const glandHole = rod / 2 + 0.03 * rod;
  const eye = 0.6 * outer;
  const pin = options.pin ?? 0.85 * eye;
  const pinOk = inRange('pin', pin, [0.3 * eye, 1.2 * eye]);
  if (!pinOk.ok) return pinOk;
  const seam = length - gland * 0.6;
  const m = model();
  m.revolve({
    points: [
      [0, 0],
      [outer - chamfer, 0],
      [outer, chamfer],
      [outer, seam - 0.02 * bore],
      [outer - 0.015 * bore, seam],
      [outer, seam + 0.02 * bore],
      [outer, length - chamfer],
      [outer - chamfer, length],
      [glandHole, length],
      [glandHole, length - gland],
      [bore / 2, length - gland],
      [bore / 2, cap],
      [0, cap],
    ],
    segments,
    label: `${name}-barrel`,
  });
  const piston = cap + end + extension * stroke;
  const exposed = 0.6 * bore;
  const top = length + exposed + extension * stroke;
  const rodChamfer = 0.04 * rod;
  m.revolve({
    points: [
      [0, piston],
      [bore / 2 - 0.01 * bore, piston],
      [bore / 2 - 0.01 * bore, piston + pistonLength],
      [rod / 2, piston + pistonLength],
      [rod / 2, top - rodChamfer],
      [rod / 2 - rodChamfer, top],
      [0, top],
    ],
    segments,
    label: `${name}-rod`,
  });
  const thickness = 1.2 * eye;
  // Eyes stand off their mounting faces by a hair, so a turned assembly never makes the
  // coplanar contact cross by rounding.
  const standoff = 0.002 * bore;
  appendEye(m, { radius: eye, hole: pin * 1.04, thickness, label: `${name}-eye` });
  m.translate(sel.createdBy(`${name}-eye`), [0, -standoff, 0]);
  appendEye(m, { radius: eye, hole: pin * 1.04, thickness, label: `${name}-rod-eye`, up: true });
  m.translate(sel.createdBy(`${name}-rod-eye`), [0, top + standoff, 0]);
  m.assign(sel.createdBy(`${name}-barrel`), 'paint');
  m.assign(sel.createdBy(`${name}-rod`), 'chrome');
  m.assign(sel.createdBy(`${name}-eye`).or(sel.createdBy(`${name}-rod-eye`)), 'steel');
  const done = finishPart(
    m,
    name,
    { baseEye: [0, -eye - standoff, 0], rodEye: [0, top + eye + standoff, 0] },
    {
      pinToPin: top + 2 * (eye + standoff),
      barrelLength: length,
      pin,
      eyeRadius: eye,
      eyeThickness: thickness,
    },
  );
  if (!done.ok) return done;
  return ok(done.value);
}

export interface SlideRailOptions extends RecipeNaming {
  /** Rail length along Z, centred on z = 0 (meters). */
  readonly length: number;
  /** Rail width along X. */
  readonly width: number;
  /** Rail height along +Y from y = 0 (default 0.9 x width). */
  readonly height?: number;
  /** Carriage length along Z (default 2 x width). */
  readonly carriage?: number;
  /** Carriage position along the rail, 0 = at -Z end, 1 = at +Z end (default 0.5). */
  readonly position?: number;
  /** Distance between mounting holes (default 3 x width). */
  readonly holePitch?: number;
}

/** Declared ranges; the other sizes scale with the rail width. */
export const SLIDE_RAIL_RANGES = {
  width: [0.005, 0.1],
  lengthWidths: [4, 200],
  heightWidths: [0.6, 1.2],
  carriageWidths: [1.2, 4],
  position: [0, 1],
  holePitchWidths: [2, 10],
} as const satisfies Record<string, Range>;

/**
 * Profiled linear guide along Z: a rail with chamfered mounting holes (role `bevel`
 * of `<name>-rail`) and U ball
 * tracks cut as panel lines along both sides (`<name>-rail`, `<name>-track`, slot
 * `steel`), and a carriage wrapping it with clearance (`<name>-carriage`, `paint`)
 * between two end seals (`<name>-seal`, `rubber`). Anchors: `carriageTop`.
 */
export function slideRail(options: SlideRailOptions): Result<RecipePart, ModelingError> {
  const name = options.name ?? 'rail';
  const { length, width } = options;
  const height = options.height ?? 0.9 * width;
  const carriage = options.carriage ?? 2 * width;
  const position = options.position ?? 0.5;
  const holePitch = options.holePitch ?? 3 * width;
  const checked = checkRanges([
    ['width', width, SLIDE_RAIL_RANGES.width],
    ['length', length, [width * 4, width * 200]],
    ['height', height, [width * 0.6, width * 1.2]],
    ['carriage', carriage, [width * 1.2, Math.min(width * 4, length * 0.8)]],
    ['position', position, SLIDE_RAIL_RANGES.position],
    ['holePitch', holePitch, [width * 2, width * 10]],
  ]);
  if (!checked.ok) return checked;
  const rail = `${name}-rail`;
  const holes = Math.max(1, Math.floor(length / holePitch));
  const first = (length - (holes - 1) * holePitch) / 2;
  const hole = 0.18 * width;
  const m = model();
  m.extrudePolygon({
    points: [
      [-width / 2, 0],
      [width / 2, 0],
      [width / 2, length],
      [-width / 2, length],
    ],
    holes: Array.from({ length: holes }, (_, i) => circle(hole, 16, [0, first + i * holePitch])),
    depth: height,
    label: rail,
  });
  // Chamfered mouths on the mounting holes (top face; the rail stands on the bottom).
  m.bevel(
    sel
      .createdBy(rail, 'hole')
      .toEdges('touching')
      .and(sel.createdBy(rail, 'top').toEdges('touching')),
    { width: 0.35 * hole, segments: 1, label: rail },
  );
  m.rotate(sel.createdBy(rail), 'x', -90);
  m.translate(sel.createdBy(rail), [0, 0, length / 2]);
  for (const side of ['+x', '-x'] as const) {
    m.panelLine(
      {
        faces: sel.createdBy(rail, 'side').and(sel.facing(side)),
        point: [0, height * 0.62, 0],
        normal: [0, 1, 0],
      },
      { width: height * 0.2, depth: width * 0.1, profile: 'u', label: `${name}-track` },
    );
  }
  const c = 0.03 * width;
  const outer = width * 1.1;
  const bottom = height * 0.3;
  const top = height + 0.45 * width;
  const profile: Point2[] = [
    [-outer, bottom],
    [-width / 2 - c, bottom],
    [-width / 2 - c, height + c],
    [width / 2 + c, height + c],
    [width / 2 + c, bottom],
    [outer, bottom],
    [outer, top],
    [-outer, top],
  ];
  const seal = 0.06 * width;
  const gap = 0.004 * width;
  const span = carriage + 2 * (seal + gap);
  const center = -length / 2 + span / 2 + position * (length - span);
  m.extrudePolygon({ points: profile, depth: carriage, label: `${name}-carriage` });
  m.translate(sel.createdBy(`${name}-carriage`), [0, 0, center - carriage / 2]);
  for (const z of [center - carriage / 2 - gap - seal, center + carriage / 2 + gap]) {
    const label = `${name}-seal-${z < center ? 'a' : 'b'}`;
    m.extrudePolygon({ points: profile, depth: seal, label });
    m.translate(sel.createdBy(label), [0, 0, z]);
  }
  m.assign(sel.all(), 'steel');
  m.assign(sel.createdBy(`${name}-carriage`), 'paint');
  m.assign(sel.createdBy(`${name}-seal-a`).or(sel.createdBy(`${name}-seal-b`)), 'rubber');
  return finishPart(
    m,
    name,
    { carriageTop: [0, top, center], railTop: [0, height, 0] },
    { holes, carriageCenter: center, travel: length - span },
  );
}
