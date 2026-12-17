// Industrial centrifugal pump set for the pump hall: geometry from the modelling kernel,
// wear from baked curvature / occlusion / position masks composed into one PBR atlas.
//
// Metres, Y up, origin on the floor at the plinth centre. Shaft axis along +X, discharge
// train along -Z, suction toward -X, guard rail on the +X (aisle) edge.
import { type AssetsJob, composeSurface, type Model, model, path, sel, type SurfaceTextures } from '@forgeax/engine/modeling';
import { AssetGuid, definePackageId } from '@forgeax/engine/pack/source';
import { moduleDigest } from '@forgeax/engine/modeling/tools';
import { Materials } from '@forgeax/engine/render';
import type { Asset, AssetGuid as AssetGuidValue, MeshAsset } from '@forgeax/engine/types';
import { ok, type Result } from '@forgeax/engine/types';
import { HALL_PACKAGE_ID, PLINTH_BLOCKS } from './layout.ts';
import { paintedSteel, rustedSteel } from './painted-steel.ts';

type P2 = readonly [number, number];
type V3 = readonly [number, number, number];
type Dir = '+x' | '-x' | '+y' | '-y' | '+z' | '-z';
/** A lathe profile point `[radius, along axis, corner softening?]`. */
type ProfilePoint = readonly [number, number, number?];

const BLUE = 'paint-blue';
const GREEN = 'paint-green';
const RED = 'paint-red';
const YELLOW = 'paint-yellow';
const STEEL = 'bare-steel';
const CONCRETE = 'concrete';
const PAINTED = [BLUE, GREEN, RED, YELLOW] as const;

/** One export mode for the mesh and for the bake: the baked frame is the rendered frame. */
const NORMALS = { mode: 'weighted', bevelBorrow: 60 } as const;

const DEG = Math.PI / 180;
const PLINTH_TOP = 0.75;
/** Casing centre: the shaft axis runs along +X through this point. */
const C: V3 = [-0.95, 3.0, 1.1];
/** Drum radius the spiral collects around, and the spiral's sweep. */
const SPIRAL_FROM = 610;
const SPIRAL_SPAN = 340;
/** Radius of the throat centre from the shaft: the scroll's last section, at the casing's foot. */
const THROAT = 0.86 + 0.62;
/** Discharge axis height. */
const DISCHARGE_Y = C[1] - THROAT;
/** The throat necks down from the last scroll section to the pipe over this run. */
const NOZZLE_RUN = 0.6;
/** Discharge pipe and flange radii: 0.75 m pipe, 1.05 m flanges. */
const PIPE = 0.375;
const FLANGE = 0.5;

// ---- small geometry helpers --------------------------------------------------------------

/** Hard normals only where the surface really breaks; softened corners stay one smoothing group. */
function settle(m: Model): Model {
  const hard = sel.edges.dihedral('>', 58);
  if (m.count(hard) > 0) m.markSharp(hard);
  return m;
}

function orient(m: Model, dir: Dir, at: V3): Model {
  const all = sel.all();
  if (dir === '-y') m.rotate(all, 'x', 180);
  else if (dir === '+x') m.rotate(all, 'z', -90);
  else if (dir === '-x') m.rotate(all, 'z', 90);
  else if (dir === '+z') m.rotate(all, 'x', 90);
  else if (dir === '-z') m.rotate(all, 'x', -90);
  m.translate(all, [at[0], at[1], at[2]]);
  return m;
}

/** Turn a part built along +Y toward an arbitrary unit direction, then move it. */
function aim(m: Model, d: V3, at: V3): Model {
  const all = sel.all();
  const tilt = Math.acos(Math.max(-1, Math.min(1, d[1]))) / DEG;
  if (Math.abs(tilt) > 1e-6) m.rotate(all, 'z', -tilt);
  const yaw = Math.atan2(-d[2], d[0]) / DEG;
  if (Math.abs(yaw) > 1e-6 && Math.abs(tilt) > 1e-6) m.rotate(all, 'y', yaw);
  m.translate(all, [at[0], at[1], at[2]]);
  return m;
}

/** Round every interior corner of a profile: cast parts have no knife edges and no dead-sharp roots. */
function soften(points: readonly ProfilePoint[], size: number): P2[] {
  const out: P2[] = [];
  for (let i = 0; i < points.length; i++) {
    const p = points[i] as ProfilePoint;
    const r = p[2] ?? size;
    const a = points[i - 1];
    const b = points[i + 1];
    if (a === undefined || b === undefined || r <= 0) {
      out.push([p[0], p[1]]);
      continue;
    }
    const la = Math.hypot(a[0] - p[0], a[1] - p[1]);
    const lb = Math.hypot(b[0] - p[0], b[1] - p[1]);
    const ra = Math.min(r, la * 0.45) / la;
    const rb = Math.min(r, lb * 0.45) / lb;
    const pa: P2 = [p[0] + (a[0] - p[0]) * ra, p[1] + (a[1] - p[1]) * ra];
    const pb: P2 = [p[0] + (b[0] - p[0]) * rb, p[1] + (b[1] - p[1]) * rb];
    out.push(pa, [(pa[0] + pb[0]) / 4 + p[0] / 2, (pa[1] + pb[1]) / 4 + p[1] / 2], pb);
  }
  return out;
}

interface LatheOptions {
  readonly segments: number;
  readonly slot: string;
  readonly soften?: number;
  readonly dir?: Dir;
  readonly at?: V3;
}

/**
 * A turned or cast body of revolution. Painted bodies unwrap as two straight half-shells cut
 * on meridians only, so every softened rim lies inside a chart and the curvature bake sees it.
 */
function lathe(points: readonly ProfilePoint[], o: LatheOptions): Model {
  const m = model();
  m.revolve({ points: soften(points, o.soften ?? 0.012), segments: o.segments, material: o.slot });
  if (o.slot === STEEL) m.uv.project({ mode: 'box', scale: 1 });
  else {
    m.markSeam(sel.side([0, 0, 0], [1, 0, 0]).boundary());
    m.uv.unwrap({ method: 'rectify', seams: 'marked' });
  }
  settle(m);
  return orient(m, o.dir ?? '+y', o.at ?? [0, 0, 0]);
}

/** A bevelled block with box-projected charts (each bevel stays attached to a face). */
function block(size: V3, center: V3, slot: string, bevel: number): Model {
  const m = model();
  m.box({ size: [size[0], size[1], size[2]], center: [center[0], center[1], center[2]], material: slot });
  if (bevel > 0) m.bevel(sel.edges.dihedral('>', 80), { width: bevel, segments: 2 });
  m.uv.project({ mode: 'box', scale: 1 });
  return settle(m);
}

/** A bevelled plate from an XY outline, `depth` thick along +Z from z = 0. */
function plate(outline: readonly P2[], depth: number, slot: string, bevel: number): Model {
  const m = model();
  m.extrudePolygon({ points: outline, depth, material: slot });
  if (bevel > 0) m.bevel(sel.edges.dihedral('>', 50), { width: bevel, segments: 2 });
  m.uv.project({ mode: 'box', scale: 1 });
  return settle(m);
}

function circle(radius: number, sides: number): P2[] {
  const out: P2[] = [];
  for (let i = 0; i < sides; i++) out.push([Math.cos((i / sides) * Math.PI * 2) * radius, Math.sin((i / sides) * Math.PI * 2) * radius]);
  return out;
}

/** A round bar or pipe wall along a path; open ends, which always run into another part. */
function tube(points: readonly V3[], radius: number, slot: string, bend?: { radius: number; segments: number }, up?: V3): Model {
  const m = model();
  const pts = points.map((p) => [p[0], p[1], p[2]] as [number, number, number]);
  m.sweep({
    profile: circle(radius, radius > 0.2 ? 32 : radius > 0.06 ? 16 : 10),
    path: bend === undefined ? pts : path.polyline(pts, bend),
    caps: false,
    material: slot,
    ...(up === undefined ? {} : { up: [up[0], up[1], up[2]] as [number, number, number] }),
  });
  if (slot === STEEL) m.uv.project({ mode: 'box', scale: 1 });
  return settle(m);
}

/** Hex head, chamfered crown, standing on y = 0 along +Y. */
function boltHead(r: number, h: number): Model {
  const m = model();
  m.revolve({ points: [[r, 0], [r, h * 0.72], [r * 0.8, h], [0, h]], segments: 6, material: STEEL });
  m.uv.project({ mode: 'box', scale: 1 });
  return settle(m);
}

/** Hex nut with the stud end standing through it. */
function nut(r: number, h: number): Model {
  const m = model();
  m.revolve({
    points: [[r, 0], [r, h * 0.72], [r * 0.8, h], [r * 0.5, h], [r * 0.5, h * 1.6], [r * 0.4, h * 1.78], [0, h * 1.78]],
    segments: 6,
    material: STEEL,
  });
  m.uv.project({ mode: 'box', scale: 1 });
  return settle(m);
}

/** A circle of fasteners about +Y in an assembly that is still in its lathe frame. */
function boltCircle(asm: Model, count: number, radius: number, y: number, r: number, h: number, kind: 'head' | 'nut' | 'nut-down' | 'head-down'): void {
  const b = kind.startsWith('nut') ? nut(r, h) : boltHead(r, h);
  if (kind.endsWith('down')) b.rotate(sel.all(), 'x', 180);
  b.rotate(sel.all(), 'y', 180 / count);
  const a = (180 / count) * DEG;
  b.translate(sel.all(), [Math.sin(a) * radius, y, Math.cos(a) * radius]);
  asm.array(b, { radial: { count, axis: 'y' } });
}

interface FlangeOptions {
  readonly slot: string;
  readonly dir: Dir;
  readonly at: V3;
  readonly outer?: number;
  readonly thickness?: number;
  readonly hub?: number;
  readonly bolts?: number;
  readonly bolt?: number;
}

/**
 * Two weld-neck flanges bolted face to face: tapered hubs, softened rims, a gasket groove
 * between the faces, heads on one side and nuts with stud ends on the other.
 */
function flangePair(pipe: number, o: FlangeOptions): Model {
  const outer = o.outer ?? pipe + 0.17;
  const t = o.thickness ?? 0.075;
  const hub = o.hub ?? 0.13;
  const g = 0.007;
  const T = g + t;
  // A weld neck is a straight cone into a square-edged ring, not a rounded bulge.
  const neck = pipe + 0.05;
  const asm = lathe(
    [
      [pipe - 0.004, -(T + hub), 0],
      [pipe + 0.008, -(T + hub), 0.004],
      [neck, -T, 0.008],
      [outer, -T, 0.006],
      [outer, -g, 0.004],
      [outer - 0.014, -g, 0],
      [outer - 0.014, g, 0],
      [outer, g, 0.004],
      [outer, T, 0.006],
      [neck, T, 0.008],
      [pipe + 0.008, T + hub, 0.004],
      [pipe - 0.004, T + hub, 0],
    ],
    { segments: 48, slot: o.slot },
  );
  const n = o.bolts ?? 20;
  const r = o.bolt ?? 0.03;
  const ring = (outer + neck) / 2 + 0.005;
  boltCircle(asm, n, ring, T, r, r * 0.95, 'head');
  boltCircle(asm, n, ring, -T, r, r * 0.95, 'nut-down');
  return orient(asm, o.dir, o.at);
}

/** A blind flange closing a pipe end: plate, raised boss, bolt circle. */
function blindFlange(pipe: number, o: FlangeOptions): Model {
  const outer = o.outer ?? pipe + 0.17;
  const t = o.thickness ?? 0.075;
  const hub = o.hub ?? 0.13;
  const g = 0.007;
  const neck = pipe + 0.065;
  const top = g + t;
  const asm = lathe(
    [
      [pipe - 0.004, -(top + hub), 0],
      [pipe + 0.04, -(top + hub * 0.3), 0.04],
      [neck, -top, 0.02],
      [outer, -top, 0.016],
      [outer, -g, 0.006],
      [outer - 0.014, -g, 0],
      [outer - 0.014, g, 0],
      [outer, g, 0.006],
      [outer, top, 0.016],
      [pipe * 0.55, top, 0.02],
      [pipe * 0.5, top + 0.035, 0.012],
      [pipe * 0.2, top + 0.035, 0.012],
      [pipe * 0.16, top + 0.06, 0.01],
      [0, top + 0.06, 0],
    ],
    { segments: 48, slot: o.slot },
  );
  const n = o.bolts ?? 20;
  const r = o.bolt ?? 0.03;
  const ring = (outer + neck) / 2 + 0.005;
  boltCircle(asm, n, ring, top, r, r * 0.95, 'head');
  boltCircle(asm, n, ring, -top, r, r * 0.95, 'nut-down');
  return orient(asm, o.dir, o.at);
}

// ---- the scroll casing --------------------------------------------------------------------

interface Section {
  /** Radial plane angle in degrees (0 = +Z, 90 = +Y). */
  readonly angle: number;
  /** Centre offset from the shaft axis and along -Z (the throat leaves the scroll straight). */
  readonly centre: number;
  readonly run: number;
  readonly halfWidth: number;
  readonly halfHeight: number;
  /** Superellipse exponent: boxy cast section on the scroll, round at the throat face. */
  readonly power: number;
}

const mixN = (a: number, b: number, t: number) => a + (b - a) * t;

/** Radius of the drum the scroll wraps, and the scroll's section at its two ends. */
const DRUM = 1.0;
// Round 39: a thinner start and a fatter end, so the spiral's growth reads as a snail shell.
const SCROLL_START = { halfHeight: 0.07, halfWidth: 0.2 };
const SCROLL_END = { halfHeight: 0.62, halfWidth: 0.56 };

/** The casing section at scroll parameter t in [0, 1], then along the throat for t in (1, 2]. */
function sectionAt(t: number): Section {
  if (t <= 1) {
    // The section grows faster than linearly: the last half turn is visibly the fat end.
    const grow = t * (0.5 + 0.5 * t);
    const halfHeight = mixN(SCROLL_START.halfHeight, SCROLL_END.halfHeight, grow);
    return {
      angle: SPIRAL_FROM - SPIRAL_SPAN * t,
      centre: DRUM - 0.14 + halfHeight,
      run: 0,
      halfWidth: mixN(SCROLL_START.halfWidth, SCROLL_END.halfWidth, grow),
      halfHeight,
      power: 2.6,
    };
  }
  const s = t - 1;
  const e = s * s * (3 - 2 * s);
  return {
    angle: 270,
    centre: THROAT,
    run: s * NOZZLE_RUN,
    halfWidth: mixN(SCROLL_END.halfWidth, PIPE, e),
    halfHeight: mixN(SCROLL_END.halfHeight, PIPE, e),
    power: mixN(2.6, 2, e),
  };
}

const SECTION_SIDES = 40;

/** Section loop in world space, grown outward by `grow`. */
function sectionLoop(s: Section, grow: number, angleOffset = 0): [number, number, number][] {
  const a = (s.angle + angleOffset) * DEG;
  const ey = Math.sin(a);
  const ez = Math.cos(a);
  const out: [number, number, number][] = [];
  for (let k = 0; k < SECTION_SIDES; k++) {
    const u = (k / SECTION_SIDES) * Math.PI * 2;
    const cu = Math.cos(u);
    const su = Math.sin(u);
    const e = 2 / s.power;
    const ax = Math.sign(cu) * Math.abs(cu) ** e * (s.halfWidth + grow);
    const ra = s.centre + Math.sign(su) * Math.abs(su) ** e * (s.halfHeight + grow);
    out.push([C[0] + ax, C[1] + ra * ey, C[2] + ra * ez - s.run]);
  }
  return out;
}

/** Cut a lofted casing shell on its mid plane and unwrap both halves as straight strips. */
function unwrapShell(m: Model): Model {
  m.markSeam(sel.edges.all(), false);
  m.markSeam(sel.side([C[0], 0, 0], [1, 0, 0]).boundary());
  m.uv.unwrap({ method: 'rectify', seams: 'marked' });
  m.markSharp(sel.edges.all(), false);
  return settle(m);
}

function scroll(): Model {
  const profiles: [number, number, number][][] = [];
  const turns = 68;
  for (let i = 0; i <= turns; i++) profiles.push(sectionLoop(sectionAt(i / turns), 0));
  for (let i = 1; i <= 6; i++) profiles.push(sectionLoop(sectionAt(1 + i / 6), 0));
  const m = model();
  m.loft({ profiles, match: 'index', caps: false, material: BLUE });
  return unwrapShell(m);
}

/** A raised flange standing square across the scroll at parameter t, `offset` metres along it. */
function jointFlange(t: number, width: number, height: number, offset: number): Model {
  const s = sectionAt(t);
  const radius = s.centre + s.halfHeight;
  const half = (width / 2 / radius) / DEG;
  const shift = (offset / radius) / DEG;
  const lip = 0.016;
  // Square shoulders with a small break: a machined flange, not a rounded strap.
  const rows: [number, number][] = [
    [1, -0.04],
    [1, height - lip],
    [0.78, height],
    [-0.78, height],
    [-1, height - lip],
    [-1, -0.04],
  ];
  const m = model();
  m.loft({
    profiles: rows.map(([k, grow], i) => sectionLoop(s, grow, shift + k * half + (i === 0 ? 0.02 : i === 5 ? -0.02 : 0))),
    match: 'index',
    caps: false,
    material: BLUE,
  });
  return unwrapShell(m);
}

/** Tangent of the scroll (direction of rising section angle) at a section. */
function tangentAt(s: Section): V3 {
  const a = s.angle * DEG;
  return [0, Math.cos(a), -Math.sin(a)];
}

/**
 * The casing is cast in two halves split on the shaft's mid plane: a heavy flange stands out
 * round the whole periphery of the spiral and down the throat, with bolts at a close pitch.
 */
function partingFlange(out: Model): void {
  const w = 0.055;
  const rise = 0.12;
  const stations: Section[] = [];
  for (let i = 0; i <= 72; i++) stations.push(sectionAt(0.03 + (0.97 * i) / 72));
  for (let i = 1; i <= 5; i++) stations.push(sectionAt(1 + (0.92 * i) / 5));
  /** A point on the section's crown line, `up` beyond the shell, `x` across the split plane. */
  const at = (s: Section, x: number, up: number): [number, number, number] => {
    const a = s.angle * DEG;
    const r = s.centre + s.halfHeight + up;
    return [C[0] + x, C[1] + r * Math.sin(a), C[2] + r * Math.cos(a) - s.run];
  };
  const box: [number, number][] = [
    [-w, -0.06],
    [-w, rise - 0.012],
    [-w + 0.012, rise],
    [w - 0.012, rise],
    [w, rise - 0.012],
    [w, -0.06],
  ];
  const m = model();
  m.loft({ profiles: stations.map((s) => box.map(([x, up]) => at(s, x, up))), match: 'index', caps: false, material: BLUE });
  out.append(unwrapShell(m));
  // Bolts every 0.16 m along the crown: heads on the cover side, nuts behind.
  let run = 0;
  let prev = at(stations[0] as Section, 0, 0);
  for (const s of stations) {
    const p = at(s, 0, rise * 0.55);
    run += Math.hypot(p[0] - prev[0], p[1] - prev[1], p[2] - prev[2]);
    prev = p;
    if (run < 0.16) continue;
    run = 0;
    const head = boltHead(0.028, 0.024);
    head.translate(sel.all(), [0, w, 0]);
    const back = nut(0.028, 0.024);
    back.rotate(sel.all(), 'x', 180);
    back.translate(sel.all(), [0, -w, 0]);
    head.append(back);
    head.rotate(sel.all(), 'z', -90);
    head.translate(sel.all(), p);
    out.append(head);
  }
}

/** Axial positions on the casing, from the shaft plane: back wall, front wall, cover face. */
const BACK = -0.42;
const FRONT = 0.5;
const COVER = 0.64;

function casing(out: Model): void {
  out.append(scroll());
  // Cast segments: each joint is two heavy flanges face to face with a row of through bolts.
  // Low cast hoops stiffen the scroll between the two bolted joints.
  for (const t of [0.1, 0.24, 0.36, 0.62, 0.74, 0.86]) out.append(jointFlange(t, 0.075, 0.045, 0));
  partingFlange(out);
  for (const t of [0.5, 0.97]) {
    const s = sectionAt(t);
    const gap = 0.006;
    const w = 0.07;
    const h = 0.13;
    out.append(jointFlange(t, w, h, gap + w / 2));
    out.append(jointFlange(t, w, h, -(gap + w / 2)));
    const tan = tangentAt(s);
    const a = s.angle * DEG;
    const e = 2 / s.power;
    const count = Math.round(7 + 6 * t);
    for (let k = 0; k < count; k++) {
      // Across the crown from cheek to cheek, widely pitched.
      const u = (0.04 + (k / (count - 1)) * 0.92) * Math.PI;
      const cu = Math.cos(u);
      const su = Math.sin(u);
      const grow = h * 0.5;
      const ax = Math.sign(cu) * Math.abs(cu) ** e * (s.halfWidth + grow);
      const ra = s.centre + Math.sign(su) * Math.abs(su) ** e * (s.halfHeight + grow);
      const at: V3 = [C[0] + ax, C[1] + ra * Math.sin(a), C[2] + ra * Math.cos(a)];
      const reach = gap + w;
      const head = boltHead(0.03, 0.026);
      head.translate(sel.all(), [0, reach, 0]);
      const back = nut(0.03, 0.026);
      back.rotate(sel.all(), 'x', 180);
      back.translate(sel.all(), [0, -reach, 0]);
      head.append(back);
      out.append(aim(head, tan, at));
    }
  }

  // Drum: back wall with the suction neck, rim under the scroll, front wall with the wheel recess.
  out.append(
    lathe(
      [
        [0.47, BACK - 0.26, 0],
        [0.47, BACK - 0.1, 0.03],
        [0.6, BACK - 0.03, 0.03],
        [DRUM - 0.05, BACK, 0.02],
        [DRUM, BACK + 0.04, 0.02],
        [DRUM, FRONT - 0.04, 0.02],
        [DRUM - 0.04, FRONT, 0.02],
        [0.72, FRONT, 0.006],
        [0.7, FRONT, 0.006],
        [0.7, 0.26, 0.02],
        [0.2, 0.26, 0],
      ],
      { segments: 64, slot: BLUE, dir: '+x', at: C },
    ),
  );
  // Back wall gussets from the suction neck to the rim.
  for (let k = 0; k < 8; k++) {
    // Inside the scroll's inner edge (about 0.8 m at the narrow end), or they show past it as spikes.
    const rib = plate([[0.5, 0], [0.76, 0], [0.76, 0.05], [0.6, 0.2], [0.5, 0.2]], 0.06, BLUE, 0.012);
    rib.translate(sel.all(), [0, 0, -0.03]);
    // Outline X is radial, Y is depth out of the back wall: stand it on the wall, then spin it.
    rib.rotate(sel.all(), 'z', 90);
    rib.translate(sel.all(), [C[0] + BACK, C[1], C[2]]);
    rib.rotate(sel.all(), 'x', 22.5 + k * 45, [C[0], C[1], C[2]]);
    out.append(rib);
  }

  // Cover: a heavy ring standing proud of the front wall, with its bolt circle.
  const cover = lathe(
    [
      [0.66, 0, 0],
      [0.66, COVER - FRONT - 0.04, 0.012],
      [0.7, COVER - FRONT, 0.014],
      [0.99, COVER - FRONT, 0.02],
      [0.99, 0.02, 0.014],
      [0.96, -0.02, 0],
    ],
    { segments: 64, slot: BLUE },
  );
  boltCircle(cover, 24, 0.88, COVER - FRONT, 0.034, 0.03, 'nut');
  out.append(orient(cover, '+x', [C[0] + FRONT, C[1], C[2]]));

  // No cheek ribs: blades standing off the curved cheek read as spikes from the aisle (three reviews).

  // Spoked wheel in the cover recess, and a hub that stands out past the cover.
  // Nine slender cast arms, not six blades: at this scale a wide spoke reads as a toy.
  const spoke = plate([[-0.065, 0.25], [0.065, 0.25], [0.04, 0.7], [-0.04, 0.7]], COVER - 0.34, BLUE, 0.014);
  spoke.rotate(sel.all(), 'y', 90);
  spoke.translate(sel.all(), [C[0] + 0.27, C[1], C[2]]);
  spoke.rotate(sel.all(), 'x', 20, [C[0], C[1], C[2]]);
  out.array(spoke, { radial: { count: 9, axis: 'x', center: [C[0], C[1], C[2]] } });
  const hub = lathe(
    [
      [0.36, 0.26, 0],
      [0.36, COVER + 0.04, 0.025],
      [0.25, COVER + 0.04, 0.012],
      [0.25, COVER + 0.14, 0.014],
      [0.16, COVER + 0.16, 0.01],
      [0.16, COVER + 0.22, 0],
    ],
    { segments: 40, slot: BLUE },
  );
  boltCircle(hub, 8, 0.305, COVER + 0.04, 0.026, 0.024, 'head');
  out.append(orient(hub, '+x', C));

  // Saddle feet under the heavy half of the casing, on a sole plate with anchor bolts.
  for (const z of [C[2] + 0.45, C[2] + 1.05]) {
    const web = plate([[-0.7, 0], [0.7, 0], [0.5, 1.2], [-0.5, 1.2]], 0.09, BLUE, 0.014);
    web.translate(sel.all(), [C[0], PLINTH_TOP + 0.06, z - 0.045]);
    out.append(web);
  }
  out.append(block([1.66, 0.07, 1.1], [C[0], PLINTH_TOP + 0.035, C[2] + 0.75], BLUE, 0.012));
  for (const x of [-0.74, 0.74]) {
    const brace = plate([[0, 0], [0.68, 0], [0.68, 0.75], [0, 0.75]], 0.07, BLUE, 0.012);
    brace.rotate(sel.all(), 'y', -90);
    brace.translate(sel.all(), [C[0] + x * 0.6 + 0.035, PLINTH_TOP + 0.06, C[2] + 0.41]);
    out.append(brace);
    for (const z of [0.32, 0.75, 1.18]) {
      const anchor = nut(0.03, 0.028);
      anchor.translate(sel.all(), [C[0] + x, PLINTH_TOP + 0.07, C[2] + z]);
      out.append(anchor);
    }
  }
}

// ---- bearing frame, coupling guard and gearbox along +X, on a fabricated base frame ----------

/** Drive line stations along +X from the casing's hub. */
const BEARING_LEN = 0.44;
// Round 39: a longer coupling spacer (0.42 to 0.8) sets the gearbox further toward the aisle,
// right of the wheel in frame, so it no longer stands over the cover and spokes.
const GUARD_LEN = 0.8;
/** The reduction gearbox: length along the shaft, top above the shaft line, half width. */
const GEAR_LEN = 0.9;
const GEAR_TOP = 0.14;
const GEAR_HALF = 0.42;
/** Round 41: the case reaches this far below the shaft line; a narrower pedestal carries it. */
const GEAR_DROP = 0.7;
/** Top of the fabricated base frame's two runners on the plinth. */
const RUNNER_TOP = PLINTH_TOP + 0.24;

/** An I-section along +X: flanges and web, as rolled steel is. */
function iBeam(x0: number, x1: number, y: number, z: number, h: number, b: number): Model {
  const m = model();
  const len = x1 - x0;
  const cx = (x0 + x1) / 2;
  m.append(block([len, 0.022, b], [cx, y + h / 2 - 0.011, z], BLUE, 0.004));
  m.append(block([len, 0.022, b], [cx, y - h / 2 + 0.011, z], BLUE, 0.004));
  m.append(block([len, h - 0.04, 0.018], [cx, y, z], BLUE, 0.003));
  return m;
}

/** A forged eye bolt standing on +Y at \`at\`: collar, stem and ring. */
function eyeBolt(at: V3): Model {
  const m = lathe([[0.045, 0, 0], [0.045, 0.02, 0.005], [0.022, 0.03, 0], [0.022, 0.07, 0]], { segments: 12, slot: STEEL, soften: 0.004 });
  const ring = model();
  ring.sweep({ profile: circle(0.016, 8), path: path.arc({ radius: 0.055, angle: 360, segments: 20, axis: 'z', center: [0, 0.125, 0] }), closed: true, material: STEEL });
  ring.uv.project({ mode: 'box', scale: 1 });
  m.append(settle(ring));
  m.translate(sel.all(), [at[0], at[1], at[2]]);
  return m;
}

function driveTrain(out: Model): void {
  const [cx, cy, cz] = C;
  const x1 = cx + COVER + 0.22;
  const xb1 = x1 + BEARING_LEN;
  const xm0 = xb1 + GUARD_LEN;
  const xm1 = xm0 + GEAR_LEN;
  // Shaft from the hub through the bearing frame into the gearbox.
  out.append(lathe([[0.1, 0, 0], [0.1, xm0 - x1 + 0.1, 0]], { segments: 20, slot: STEEL, dir: '+x', at: [x1 - 0.1, cy, cz] }));

  // Bearing frame: a ribbed cast barrel with bolted end caps, carried on a tapered cast web.
  const bearing = lathe(
    [
      [0.13, -0.04, 0],
      [0.2, -0.01, 0.01],
      [0.31, -0.01, 0.012],
      [0.31, 0.06, 0.012],
      [0.25, 0.07, 0.012],
      [0.25, BEARING_LEN - 0.07, 0.012],
      [0.31, BEARING_LEN - 0.06, 0.012],
      [0.31, BEARING_LEN, 0.012],
      [0.17, BEARING_LEN, 0.01],
      [0.13, BEARING_LEN + 0.04, 0],
    ],
    { segments: 40, slot: BLUE },
  );
  boltCircle(bearing, 10, 0.28, -0.01, 0.02, 0.018, 'head-down');
  boltCircle(bearing, 10, 0.28, BEARING_LEN, 0.02, 0.018, 'head');
  out.append(orient(bearing, '+x', [x1, cy, cz]));
  for (let k = 0; k < 6; k++) {
    const rib = block([BEARING_LEN - 0.16, 0.05, 0.035], [x1 + BEARING_LEN / 2, cy + 0.27, cz], BLUE, 0.01);
    rib.rotate(sel.all(), 'x', 30 + k * 60, [cx, cy, cz]);
    out.append(rib);
  }
  const webRise = cy - 0.22 - RUNNER_TOP;
  const web = plate([[-0.34, 0], [0.34, 0], [0.22, webRise], [-0.22, webRise]], 0.1, BLUE, 0.02);
  web.translate(sel.all(), [0, 0, -0.05]);
  web.rotate(sel.all(), 'y', 90);
  web.translate(sel.all(), [x1 + BEARING_LEN / 2, RUNNER_TOP, cz]);
  out.append(web);
  for (const side of [-1, 1]) {
    const gusset = plate([[0, 0], [0.2, 0], [0, webRise * 0.7]], 0.05, BLUE, 0.01);
    gusset.translate(sel.all(), [0, 0, -0.025]);
    gusset.rotate(sel.all(), 'y', side > 0 ? -90 : 90);
    gusset.translate(sel.all(), [x1 + BEARING_LEN / 2, RUNNER_TOP, cz + side * 0.05]);
    out.append(gusset);
  }
  out.append(block([0.5, 0.05, 1.3], [x1 + BEARING_LEN / 2, RUNNER_TOP + 0.025, cz], BLUE, 0.01));

  // Flexible coupling under a sheet-steel guard (yellow, bolted to the base frame by two legs).
  const coupling = lathe(
    [
      [0.1, -0.11, 0],
      [0.15, -0.1, 0.008],
      [0.15, -0.045, 0.008],
      [0.22, -0.045, 0.008],
      [0.22, 0.045, 0.008],
      [0.15, 0.045, 0.008],
      [0.15, 0.1, 0.008],
      [0.1, 0.11, 0],
    ],
    { segments: 32, slot: BLUE, soften: 0.006 },
  );
  boltCircle(coupling, 8, 0.185, 0.045, 0.02, 0.018, 'head');
  boltCircle(coupling, 8, 0.185, -0.045, 0.02, 0.018, 'nut-down');
  out.append(orient(coupling, '+x', [xb1 + GUARD_LEN / 2, cy, cz]));
  // Round 40: the coupling stands open between the bearing frame and the gearbox, as in the
  // concept. The yellow sheet guard read as a yellow patch on the wheel, and the flared stool
  // under it as a long blue diagonal sheet across the volute; both are gone.

  // A cast reduction gearbox closes the drive line (the concept's set has no motor end in view):
  // a split housing with a chamfered top, a bolted parting flange at the shaft line, cast ribs
  // down the flanks, an inspection cover and lifting lugs, and a small bearing cap on the far end.
  const gx0 = xm0;
  const gx1 = xm1;
  const gMid = (gx0 + gx1) / 2;
  const gTop = cy + GEAR_TOP;
  const gHalf = GEAR_HALF;
  // Round 41: a compact cast gear case at the shaft line on a narrow pedestal, so the volute
  // dominates the set (the full-height box with ribs down its flanks read as a tall corrugated
  // cabinet beside the wheel). The case is chamfered top and bottom like a casting.
  const gBot = cy - GEAR_DROP;
  const body = plate(
    [
      [gx0, gBot + 0.08],
      [gx0 + 0.08, gBot],
      [gx1 - 0.08, gBot],
      [gx1, gBot + 0.08],
      [gx1, cy + 0.08],
      [gx1 - 0.12, gTop],
      [gx0 + 0.12, gTop],
      [gx0, cy + 0.08],
    ],
    gHalf * 2,
    BLUE,
    0.035,
  );
  body.translate(sel.all(), [0, 0, cz - gHalf]);
  out.append(body);
  // Round 42: the case stands on a ribbed cast pedestal: a narrower neck on a low, broad base
  // casting bolted to the frame, cast fins on both flanks running from the base out to the case's
  // overhang (a plain post read as a T of primitives; a full-width box as a cabinet).
  const pHalf = gHalf * 0.62;
  const baseHalf = gHalf + 0.1;
  const baseTop = RUNNER_TOP + 0.3;
  out.append(block([GEAR_LEN + 0.3, baseTop - RUNNER_TOP, baseHalf * 2], [gMid, (RUNNER_TOP + baseTop) / 2, cz], BLUE, 0.04));
  const ped = plate(
    [
      [gx0 + 0.02, baseTop - 0.01],
      [gx1 - 0.02, baseTop - 0.01],
      [gx1 - 0.08, gBot],
      [gx0 + 0.08, gBot],
    ],
    pHalf * 2,
    BLUE,
    0.025,
  );
  ped.translate(sel.all(), [0, 0, cz - pHalf]);
  out.append(ped);
  for (const side of [-1, 1]) {
    // Holding-down bolts along the base casting's foot.
    for (let x = gx0 - 0.08; x <= gx1 + 0.09; x += (GEAR_LEN + 0.16) / 4) {
      const b = nut(0.03, 0.03);
      b.translate(sel.all(), [x, RUNNER_TOP + 0.015, cz + side * (baseHalf + 0.04)]);
      out.append(b);
    }
    // Cast fins between the neck and the base, carrying the case's overhang.
    const rise = gBot - baseTop;
    for (const f of [0.15, 0.5, 0.85]) {
      const fin = plate([[0, 0], [baseHalf - pHalf - 0.02, 0], [gHalf - pHalf - 0.03, rise], [0, rise]], 0.045, BLUE, 0.008);
      fin.translate(sel.all(), [0, 0, -0.0225]);
      fin.rotate(sel.all(), 'y', side > 0 ? -90 : 90);
      fin.translate(sel.all(), [mixN(gx0 + 0.1, gx1 - 0.1, f), baseTop, cz + side * (pHalf - 0.01)]);
      out.append(fin);
    }
  }
  // Parting flange round the housing at the shaft line, bolted every 0.17 m along both flanks.
  out.append(block([GEAR_LEN + 0.1, 0.07, gHalf * 2 + 0.1], [gMid, cy, cz], BLUE, 0.012));
  // A bolted mounting flange where the case sits on its pedestal.
  out.append(block([GEAR_LEN - 0.06, 0.05, gHalf * 2 - 0.04], [gMid, gBot - 0.01, cz], BLUE, 0.01));
  for (const side of [-1, 1]) {
    for (let x = gx0 + 0.06; x < gx1 - 0.02; x += 0.17) {
      const b = boltHead(0.022, 0.02);
      b.translate(sel.all(), [x, cy + 0.035, cz + side * (gHalf + 0.03)]);
      out.append(b);
    }
    // Short cast ribs on the case only, over and under the parting flange.
    for (const f of [0.2, 0.5, 0.8]) {
      const x = mixN(gx0, gx1, f);
      out.append(block([0.05, GEAR_DROP - 0.14, 0.05], [x, gBot + 0.08 + (GEAR_DROP - 0.14) / 2, cz + side * (gHalf + 0.025)], BLUE, 0.01));
      out.append(block([0.05, GEAR_TOP - 0.1, 0.05], [x, cy + 0.04 + (GEAR_TOP - 0.1) / 2, cz + side * (gHalf + 0.025)], BLUE, 0.01));
    }
  }
  // Bolted inspection cover on top, a breather and two lifting lugs.
  out.append(block([0.42, 0.035, gHalf * 1.1], [gMid, gTop + 0.017, cz], BLUE, 0.008));
  for (const dx of [-0.17, 0.17])
    for (const dz of [-0.2, 0.2]) {
      const b = boltHead(0.016, 0.014);
      b.translate(sel.all(), [gMid + dx, gTop + 0.035, cz + dz * (gHalf / 0.4)]);
      out.append(b);
    }
  out.append(lathe([[0.03, 0, 0], [0.03, 0.08, 0], [0.05, 0.09, 0.005], [0.05, 0.12, 0.005], [0, 0.13, 0]], { segments: 12, slot: STEEL, at: [gMid - 0.3, gTop, cz + 0.2] }));
  for (const x of [gx0 + 0.12, gx1 - 0.12]) out.append(eyeBolt([x, gTop - 0.06, cz]));
  // Bearing caps on both ends of the shaft: small bolted bosses, not a drum end.
  for (const [dir, x] of [['-x', gx0], ['+x', gx1]] as const) {
    const cap = lathe([[0.2, 0, 0], [0.2, 0.05, 0.008], [0.14, 0.06, 0.006], [0.11, 0.1, 0.004], [0, 0.1, 0]], { segments: 28, slot: BLUE });
    boltCircle(cap, 6, 0.17, 0.05, 0.016, 0.014, 'head');
    out.append(orient(cap, dir, [x, cy, cz]));
  }

  // Base frame: two rolled I-section runners the length of the set, cross members, anchor bolts.
  const r0 = x1 - 0.1;
  const r1 = xm1 + 0.25;
  for (const side of [-1, 1]) {
    out.append(iBeam(r0, r1, PLINTH_TOP + 0.12, cz + side * 0.62, 0.24, 0.2));
    for (let x = r0 + 0.2; x < r1 - 0.05; x += 0.55) {
      const anchor = nut(0.026, 0.024);
      anchor.translate(sel.all(), [x, PLINTH_TOP + 0.022, cz + side * 0.62 + 0.07]);
      out.append(anchor);
    }
  }
  for (const x of [r0 + 0.08, (r0 + r1) / 2, r1 - 0.08]) out.append(block([0.16, 0.22, 1.1], [x, PLINTH_TOP + 0.12, cz], BLUE, 0.006));
}

// ---- discharge train, riser and overhead arch; suction line ---------------------------------

/** The run stands this far toward the aisle from the casing's plane, clear of the pedestal. */
const RUN_OFFSET = 0.85;
const ELBOW = 0.62;
/** The overhead gooseneck bends wider than the low elbows: one smooth arch, not a knuckle. */
const GOOSE = 0.84;
const RISER_Z = -2.32;
/** The overhead elbow, under the ceiling beams (the set is scaled 1.5 in the hall: 8.25 m). */
const ARCH_Y = 5.5;
/** The overhead run turns toward the wall this far, then climbs into the soffit. */
const ARCH_RUN = 1.7;
/** Above the hall's soffit (11 m) once scaled: the climb ends inside the slab. */
const SOFFIT_Y = 7.6;

function pipework(out: Model): void {
  const cx = C[0];
  const y = DISCHARGE_Y;
  const z0 = C[2] - NOZZLE_RUN;
  const R = PIPE;
  const heavy = { slot: GREEN, outer: FLANGE, thickness: 0.06, hub: 0.08, bolts: 20, bolt: 0.027 };
  const pair = (dir: Dir, at: V3) => flangePair(R, { ...heavy, dir, at });
  const px = cx + RUN_OFFSET;
  const zTurn = z0 - 0.32;
  const zRun = zTurn - RUN_OFFSET;
  // One pipe wall: out of the throat, a 45 degree offset toward the aisle, the straight run
  // through the valve, the elbow up, the riser, and the overhead elbow toward the wall.
  out.append(
    tube(
      [
        [cx, y, z0 + 0.02],
        [cx, y, zTurn],
        [px, y, zRun],
        [px, y, RISER_Z],
        [px, ARCH_Y - GOOSE - 0.1, RISER_Z],
      ],
      R,
      GREEN,
      { radius: ELBOW, segments: 10 },
    ),
  );
  // The gooseneck from the flange pair at its foot: one wide, smooth arch toward the wall.
  out.append(
    tube(
      [
        [px, ARCH_Y - GOOSE - 0.1, RISER_Z],
        [px, ARCH_Y, RISER_Z],
        [px - ARCH_RUN, ARCH_Y, RISER_Z],
        [px - ARCH_RUN, SOFFIT_Y, RISER_Z],
      ],
      R,
      GREEN,
      { radius: GOOSE, segments: 18 },
    ),
  );
  out.append(pair('-z', [cx, y, z0 - 0.02]));
  // The gate valve stands in the riser, on its axis between two flange pairs, with a spool
  // joint above it: a stack of flanges up a clean vertical pipe, as in the concept.
  const yV0 = 2.62;
  const yV1 = yV0 + 0.56;
  const yMid = (yV0 + yV1) / 2;
  out.append(pair('-z', [px, y, zRun - 0.36]));
  out.append(pair('+y', [px, yV0, RISER_Z]));
  out.append(pair('+y', [px, yV1, RISER_Z]));
  out.append(pair('+y', [px, ARCH_Y - GOOSE - 0.1, RISER_Z]));
  out.append(pair('+y', [px - ARCH_RUN, ARCH_Y + GOOSE + 0.25, RISER_Z]));

  // Gate valve: waisted body in the riser, then bonnet, yoke, rising stem and hand wheel on one
  // level axis that points out toward the aisle, the wheel upright.
  out.append(
    lathe(
      [
        [R - 0.004, 0, 0],
        [R + 0.03, 0.07, 0.01],
        [R + 0.07, 0.13, 0.015],
        [R + 0.07, 0.43, 0.015],
        [R + 0.03, 0.49, 0.01],
        [R - 0.004, 0.56, 0],
      ],
      { segments: 40, slot: GREEN, dir: '+y', at: [px, yV0, RISER_Z] },
    ),
  );
  const top = model();
  const neck = R + 0.36;
  top.append(block([0.5, 0.5, 0.3], [0, neck - 0.25, 0], GREEN, 0.04));
  top.append(block([0.7, 0.05, 0.44], [0, neck + 0.025, 0], GREEN, 0.01));
  top.append(block([0.7, 0.05, 0.44], [0, neck + 0.08, 0], GREEN, 0.01));
  for (const dx of [-0.29, -0.1, 0.1, 0.29])
    for (const dz of [-0.17, 0.17]) {
      const b = nut(0.022, 0.02);
      b.translate(sel.all(), [dx, neck + 0.105, dz]);
      top.append(b);
    }
  const yoke = neck + 0.62;
  for (const dx of [-0.22, 0.22]) top.append(tube([[dx, neck + 0.1, 0], [dx, yoke, 0]], 0.036, GREEN, undefined, [0, 0, 1]));
  top.append(block([0.58, 0.1, 0.2], [0, yoke, 0], GREEN, 0.02));
  top.append(lathe([[0.075, 0, 0], [0.075, 0.07, 0.01], [0.05, 0.09, 0]], { segments: 14, slot: GREEN, at: [0, yoke + 0.05, 0] }));
  top.append(lathe([[0.03, 0, 0], [0.03, yoke + 0.34 - neck, 0.006], [0, yoke + 0.35 - neck, 0]], { segments: 10, slot: STEEL, at: [0, neck + 0.1, 0] }));
  // Hand wheel on the stem: rim, five dished spokes, hub.
  const wheel = yoke + 0.24;
  const radius = 0.375;
  const rim = model();
  rim.sweep({ profile: circle(0.03, 12), path: path.arc({ radius, angle: 360, segments: 36, axis: 'y', center: [0, wheel, 0] }), closed: true, material: RED });
  top.append(settle(rim));
  for (let k = 0; k < 5; k++) {
    const a = (k / 5) * Math.PI * 2 + 0.3;
    const dx = Math.cos(a);
    const dz = Math.sin(a);
    top.append(
      tube(
        [
          [dx * 0.05, wheel - 0.06, dz * 0.05],
          [dx * 0.18, wheel - 0.015, dz * 0.18],
          [dx * (radius - 0.005), wheel, dz * (radius - 0.005)],
        ],
        0.022,
        RED,
        { radius: 0.1, segments: 4 },
        [0, 0, 1],
      ),
    );
  }
  top.append(lathe([[0.03, -0.1, 0], [0.085, -0.09, 0.01], [0.085, -0.03, 0.012], [0.06, -0.01, 0.01], [0.05, 0.02, 0.008], [0, 0.03, 0]], { segments: 16, slot: RED, at: [0, wheel, 0] }));
  top.rotate(sel.all(), 'z', -90);
  top.translate(sel.all(), [px, yMid, RISER_Z]);
  out.append(top);

  // Pipe stands: under the throat flange and under the valve.
  const stand = (x: number, z: number) => {
    const height = y - R - 0.12 - PLINTH_TOP;
    const web = plate([[-0.36, 0], [0.36, 0], [0.22, height], [-0.22, height]], 0.09, GREEN, 0.012);
    web.translate(sel.all(), [x, PLINTH_TOP + 0.05, z - 0.045]);
    out.append(web);
    out.append(block([0.08, height - 0.06, 0.34], [x, PLINTH_TOP + 0.05 + height / 2, z], GREEN, 0.012));
    out.append(block([0.5, 0.07, 0.3], [x, y - R - 0.085, z], GREEN, 0.014));
    out.append(block([0.9, 0.05, 0.44], [x, PLINTH_TOP + 0.025, z], GREEN, 0.01));
    for (const dx of [-0.37, 0.37])
      for (const dz of [-0.15, 0.15]) {
        const anchor = nut(0.024, 0.022);
        anchor.translate(sel.all(), [x + dx, PLINTH_TOP + 0.05, z + dz]);
        out.append(anchor);
      }
  };
  stand(cx, z0 - 0.19);
  // The valve stand sits just upstream of the valve, on the main block; the riser stands on the
  // small rear block across the floor gap.
  stand(px, zRun - 0.12);
  stand(px, -1.95);

  // Suction line toward the wall: casing flange, pipe run, wall flange, support.
  const sx = C[0] + BACK - 0.26;
  const Rs = 0.34;
  const suction = { slot: GREEN, dir: '-x' as Dir, outer: Rs + 0.16, thickness: 0.06, hub: 0.09, bolts: 14, bolt: 0.028 };
  out.append(flangePair(Rs + 0.02, { ...suction, at: [sx, C[1], C[2]], outer: 0.57 }));
  out.append(tube([[sx - 0.05, C[1], C[2]], [-3.0, C[1], C[2]]], Rs, GREEN));
  out.append(blindFlange(Rs, { ...suction, at: [-3.0, C[1], C[2]] }));
  const rise = C[1] - Rs - 0.1 - PLINTH_TOP;
  const post = plate([[-0.34, 0], [0.34, 0], [0.22, rise], [-0.22, rise]], 0.09, GREEN, 0.012);
  post.translate(sel.all(), [0, 0, -0.045]);
  post.rotate(sel.all(), 'y', 90);
  post.translate(sel.all(), [-2.2, PLINTH_TOP + 0.04, C[2]]);
  out.append(post);
  out.append(block([0.4, 0.05, 0.9], [-2.2, PLINTH_TOP + 0.025, C[2]], GREEN, 0.01));
  out.append(block([0.3, rise - 0.06, 0.07], [-2.2, PLINTH_TOP + 0.04 + rise / 2, C[2]], GREEN, 0.012));
  out.append(block([0.3, 0.07, 0.5], [-2.2, C[1] - Rs - 0.07, C[2]], GREEN, 0.014));
}

// ---- plinth and guard rail ----------------------------------------------------------------

const PLINTH: P2 = [5.2, 5.6];

/** A plain cast block: one clean chamfer, slightly heavier on the vertical arrises. */
function plinth(out: Model): void {
  for (const [x0, x1, z0, z1] of PLINTH_BLOCKS) {
    const m = model();
    m.box({ size: [x1 - x0, PLINTH_TOP, z1 - z0], center: [(x0 + x1) / 2, PLINTH_TOP / 2, (z0 + z1) / 2], material: CONCRETE });
    m.bevel(sel.edges.parallel('y', 5), { width: 0.045, segments: 2 });
    m.bevel(sel.facing('+y', 5).boundary(), { width: 0.028, segments: 1 });
    m.uv.project({ mode: 'box', scale: 1 });
    out.append(settle(m));
  }
}

/**
 * A guard frame round the aisle corner of the main block: along the aisle edge beside the drive
 * and round the corner across the front of the casing, as in the concept (one frame per pump,
 * not a rail down the row). Something heavy has leaned on the aisle span and left it sagging.
 */
function guardRail(out: Model): void {
  const x = PLINTH[0] / 2 - 0.16;
  const zBack = -0.75;
  const zFront = PLINTH[1] / 2 - 0.18;
  const span = zFront - zBack;
  const back = 0.55;
  /** The front span runs across the casing's foot toward the wall. */
  const xFront = x - 2.3;
  const base = PLINTH_TOP;
  const r = 0.021;
  const high = base + 1.1;
  const mid = base + 0.56;
  const at = (f: number) => zBack + span * f;
  out.append(
    tube(
      [
        [x - back, base + 0.01, zBack],
        [x - back, high, zBack],
        [x, high, zBack],
        [x + 0.012, high - 0.012, at(0.12)],
        [x + 0.075, high - 0.06, at(0.29)],
        [x + 0.01, high - 0.008, at(0.46)],
        [x, high, zFront],
        [x - 0.9, high - 0.01, zFront + 0.01],
        [xFront, high, zFront],
        [xFront, base + 0.01, zFront],
      ],
      r,
      YELLOW,
      { radius: 0.12, segments: 5 },
      [1, 0, 0],
    ),
  );
  out.append(
    tube(
      [
        [x - back, mid, zBack],
        [x, mid, zBack],
        [x, mid, zFront],
        [xFront, mid, zFront],
      ],
      r,
      YELLOW,
      { radius: 0.12, segments: 5 },
    ),
  );
  // Toe board along the aisle span, bent where the rail sags.
  out.append(block([0.012, 0.12, span - 0.3], [x + 0.03, base + 0.07, at(0.5)], YELLOW, 0.003));
  const feet: (readonly [number, number, boolean])[] = [
    [x - back, zBack, false],
    [x, zBack + 0.12, true],
    [x, at(0.5), true],
    [x, zFront, true],
    [x - 1.15, zFront, true],
    [xFront, zFront, false],
  ];
  for (const [fx, fz, post] of feet) {
    if (post) out.append(tube([[fx, base + 0.01, fz], [fx, high, fz]], r, YELLOW, undefined, [1, 0, 0]));
    out.append(block([0.15, 0.012, 0.15], [fx, base + 0.006, fz], YELLOW, 0.004));
    out.append(lathe([[r, 0, 0], [r + 0.012, 0, 0.004], [r + 0.012, 0.03, 0.006], [r, 0.045, 0]], { segments: 12, slot: YELLOW, at: [fx, base + 0.012, fz], soften: 0.004 }));
    // Welded sleeves where the mid rail meets each post.
    if (post) out.append(lathe([[r, 0, 0], [r + 0.008, 0.008, 0.003], [r + 0.008, 0.062, 0.003], [r, 0.07, 0]], { segments: 12, slot: YELLOW, at: [fx, mid - 0.035, fz], soften: 0.003 }));
    for (const dx of [-0.052, 0.052])
      for (const dz of [-0.052, 0.052]) {
        const b = boltHead(0.012, 0.01);
        b.translate(sel.all(), [fx + dx, base + 0.012, fz + dz]);
        out.append(b);
      }
  }
}

// ---- assembly ----------------------------------------------------------------------------

const slotFaces = (slots: readonly string[]) => {
  let s = sel.material(slots[0] as string);
  for (const slot of slots.slice(1)) s = s.or(sel.material(slot));
  return s;
};

/** The whole pump set as one session; painted faces still carry per-part charts in metres. */
export function buildPump(): Model {
  const m = model();
  plinth(m);
  casing(m);
  driveTrain(m);
  pipework(m);
  guardRail(m);
  return m;
}

// ---- public API ---------------------------------------------------------------------------

type Rgb = readonly [number, number, number];

/** Two atlases: the casing and drive train with the small coloured parts, and the pipework. */
const ATLAS_SETS: readonly { readonly name: string; readonly paint: Readonly<Record<string, Rgb>>; readonly bars: readonly string[] }[] = [
  // Round 42: slate blue (was [0.025, 0.1, 0.24]): the enamel read as saturated CG blue.
  // Round 43: a richer steel blue ([0.034, 0.096, 0.19] read dark), and safety-yellow rails
  // (was [0.44, 0.245, 0.014], read dull orange-brown).
  // Round 44: oily desaturated slate-teal steel (was [0.055, 0.14, 0.28], read saturated and plastic).
  { name: 'machine', paint: { [BLUE]: [0.05, 0.12, 0.165], [YELLOW]: [0.62, 0.43, 0.02], [RED]: [0.3, 0.03, 0.022] }, bars: [RED, YELLOW] },
  { name: 'pipework', paint: { [GREEN]: [0.034, 0.098, 0.044] }, bars: [] },
];

export interface PumpOptions {
  /** Atlas size of each texture set (default 2048). */
  readonly atlas?: number;
  /** Called as each stage starts; the build host may time stages with it. */
  readonly onStage?: (stage: string) => void;
}

/** Output keys of `pumpAssets`, for a host that publishes them as cook sources. */
export const PUMP_OUTPUT_KEYS: readonly string[] = [
  'mesh/pump-set',
  ...['machine', 'pipework', 'steel'].flatMap((set) => ['albedo', 'normal', 'orm'].map((map) => `texture/pump/${set}-${map}`)),
  ...[...PAINTED, STEEL].map((slot) => `material/pump-${slot}`),
].sort();

/**
 * The pump set and everything it needs: `mesh/pump-set`, `texture/pump/<set>-<map>` and
 * `material/pump-<slot>`. The mesh's `concrete` slot points at `guid('material/concrete')`,
 * which the hall supplies. Deterministic: output depends on this source and `options` only.
 */
export function pumpAssetsResult(
  guid: (key: string) => AssetGuidValue,
  text: (key: string) => string,
  options: PumpOptions = {},
): Result<Record<string, Asset>, { readonly code: string; readonly expected: string }> {
  const atlas = options.atlas ?? 2048;
  const stage = options.onStage ?? (() => undefined);
  stage('geometry');
  const m = buildPump();
  stage('pack');
  const densities = ATLAS_SETS.map((set) => {
    const packed = m.uv.pack({ faces: slotFaces(Object.keys(set.paint)), resolution: atlas, padding: 8 });
    const metrics = (packed.diagnostics ?? []).map((d) => (d.detail as { metrics?: { texelsPerMeter?: number } } | undefined)?.metrics?.texelsPerMeter);
    return metrics.find((v) => v !== undefined) ?? atlas / 14;
  });
  stage('export');
  const finished = m.finish({ key: 'pump-set', normals: NORMALS });
  if (!finished.ok) return finished;
  const exported = finished.value['mesh/pump-set'] as MeshAsset;
  const out: Record<string, Asset> = {};
  const publish = (name: string, textures: SurfaceTextures, slots: readonly string[], triplanar?: { space: 'object'; scale: number; sharpness: number }) => {
    out[`texture/pump/${name}-albedo`] = textures.baseColor;
    out[`texture/pump/${name}-normal`] = textures.normal;
    out[`texture/pump/${name}-orm`] = textures.orm;
    for (const slot of slots) {
      out[`material/pump-${slot}`] = Materials.standard({
        baseColor: [1, 1, 1, 1],
        baseColorTexture: text(`texture/pump/${name}-albedo`),
        normalTexture: text(`texture/pump/${name}-normal`),
        metallicRoughnessTexture: text(`texture/pump/${name}-orm`),
        ...(triplanar === undefined ? { occlusionTexture: text(`texture/pump/${name}-orm`) } : { triplanar }),
        metallic: 1,
        roughness: 1,
      });
    }
  };
  // One composition per atlas: its intermediate images are released before the next starts.
  for (const [index, set] of ATLAS_SETS.entries()) {
    stage(`surface ${set.name}`);
    const surface = composeSurface((s) =>
      paintedSteel(s, m, { size: atlas, paint: set.paint, bars: set.bars, density: densities[index] as number, seed: 1000 + index * 100 }),
    );
    if (!surface.ok) return surface;
    publish(set.name, surface.value, Object.keys(set.paint));
  }
  stage('surface steel');
  const steel = composeSurface((s) => rustedSteel(s));
  if (!steel.ok) return steel;
  // Fasteners keep box charts in metres; projecting in object space gives them one grain.
  publish('steel', steel.value, [STEEL], { space: 'object', scale: 1 / 0.35, sharpness: 6 });
  out['mesh/pump-set'] = {
    ...exported,
    materialSlots: (exported.materialSlots ?? []).map((slot) => {
      const material = slot.slotName === CONCRETE ? 'material/concrete' : `material/pump-${slot.slotName}`;
      return { slotName: slot.slotName, sourceKey: `vault:${material}`, defaultMaterial: guid(material) };
    }),
  };
  stage('done');
  return ok(out);
}

/** `pumpAssetsResult` for a Pack build that spreads the outputs; a failure throws its error. */
export function pumpAssets(guid: (key: string) => AssetGuidValue, text: (key: string) => string, options: PumpOptions = {}): Record<string, Asset> {
  const result = pumpAssetsResult(guid, text, options);
  if (!result.ok) throw new Error(`pump: ${result.error.code}: ${result.error.expected}`);
  return result.value;
}

/**
 * The same build as a deferred job, cooked off the Pack build's clock: a game Pack publishes
 * `assetsJobSources(PUMP_JOB, { key: 'pump-set', packageId, params, outputs: PUMP_OUTPUT_KEYS })`
 * and its build plugin registers `createMeshJobCooker([PUMP_JOB])`.
 */
export const PUMP_JOB: AssetsJob<{ readonly atlas: number }> = {
  kind: 'assets',
  name: 'vault-pump-set',
  // The cook key hashes only `build`'s own text; the digest of this module and the helpers it
  // imports makes a geometry or surface edit miss the cache instead of reusing stale outputs.
  fingerprint: moduleDigest(import.meta.url),
  build: ({ atlas }, { packageId }) =>
    pumpAssetsResult(
      // The plinth's concrete belongs to the hall Pack; everything else is the pump's own.
      (key) => AssetGuid.derive(key === 'material/concrete' ? definePackageId(HALL_PACKAGE_ID) : packageId, key),
      (key) => AssetGuid.format(AssetGuid.derive(packageId, key)),
      { atlas },
    ),
};
