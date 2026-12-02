// The survey rover of shot 1: a small four-wheeled instrument carrier with a sensor mast.
// Geometry from modelling sessions; wear composed from baked curvature, occlusion and
// position (rover-surface.ts) into two atlases, published as one cooked job.
//
// Metres, Y up, +Z forward, origin on the ground under the middle of the wheelbase.
import { type AssetsJob, composeSurface, type Model, model, path, sel, type SurfaceTextures } from '@forgeax/engine/modeling';
import { moduleDigest } from '@forgeax/engine/modeling/tools';
import { AssetGuid } from '@forgeax/engine/pack/source';
import { Materials } from '@forgeax/engine/render';
import type { Asset, AssetGuid as AssetGuidValue, MeshAsset } from '@forgeax/engine/types';
import { ok, type Result } from '@forgeax/engine/types';
import { roverPaint, roverRubber, roverSteel } from './rover-surface.ts';

type P2 = readonly [number, number];
type V3 = readonly [number, number, number];
type Dir = '+x' | '-x' | '+y' | '-y' | '+z' | '-z';
/** A lathe profile point `[radius, along axis, corner softening?]`. */
type ProfilePoint = readonly [number, number, number?];

const WHITE = 'paint-white';
const YELLOW = 'paint-yellow';
const CASE = 'case';
const TRIM = 'trim';
const RUBBER = 'rubber';
const FRAME = 'frame';
const STEEL = 'steel';
const LIGHT = 'tail-light';
const SENSOR = 'sensor';
/** Slots whose charts are projected in metres and never packed into an atlas. */
const PROJECTED: readonly string[] = [STEEL, LIGHT, SENSOR];

/** One export mode for the mesh and for the bake: the baked frame is the rendered frame. */
const NORMALS = { mode: 'weighted', bevelBorrow: 60 } as const;
const DEG = Math.PI / 180;
const t3 = (v: V3): [number, number, number] => [v[0], v[1], v[2]];

/** The package: wheel centres, tyre size, and the body they carry. */
export const ROVER = Object.freeze({
  // Big knobbly tyres: the concept's wheels stand nearly as tall as the body.
  wheelRadius: 0.33,
  tyreHalf: 0.15,
  /** Wheel centre from the middle plane, and from the middle of the wheelbase. */
  track: 0.56,
  axle: 0.47,
  /** Body half width; deck height. */
  half: 0.36,
  deck: 0.78,
  mastTop: 1.62,
});
const R = ROVER;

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
  m.translate(all, t3(at));
  return m;
}

/** Round every interior corner of a profile: moulded and spun parts have no knife edges. */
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
 * A turned, spun or moulded body of revolution about +Y. Atlas slots unwrap as two straight
 * half-shells cut on meridians, so every softened rim lies inside a chart for the curvature bake.
 */
function lathe(points: readonly ProfilePoint[], o: LatheOptions): Model {
  const m = model();
  m.revolve({ points: soften(points, o.soften ?? 0.004), segments: o.segments, material: o.slot });
  if (PROJECTED.includes(o.slot)) m.uv.project({ mode: 'box', scale: 1 });
  else {
    m.markSeam(sel.side([0, 0, 0], [1, 0, 0]).boundary());
    m.uv.unwrap({ method: 'rectify', seams: 'marked' });
  }
  settle(m);
  return orient(m, o.dir ?? '+y', o.at ?? [0, 0, 0]);
}

/** A bevelled block with box-projected charts (each bevel stays attached to a face). */
function block(size: V3, center: V3, slot: string, bevel: number, segments = 2): Model {
  const m = model();
  m.box({ size: t3(size), center: t3(center), material: slot });
  if (bevel > 0) m.bevel(sel.edges.dihedral('>', 80), { width: bevel, segments });
  m.uv.project({ mode: 'box', scale: 1 });
  return settle(m);
}

/** A bevelled plate from an XY outline, `depth` thick along +Z from z = 0. */
function plate(outline: readonly P2[], depth: number, slot: string, bevel: number): Model {
  const m = model();
  m.extrudePolygon({ points: outline, depth, material: slot });
  if (bevel > 0) {
    m.markSharp(sel.edges.all(), false);
    m.bevel(sel.edges.dihedral('>', 50), { width: bevel, segments: 2 });
  }
  m.uv.project({ mode: 'box', scale: 1 });
  return settle(m);
}

/** A plate drawn in side view (`[z, y]` outline) spanning x from `x0` to `x0 + width`. */
function sidePlate(outline: readonly P2[], x0: number, width: number, slot: string, bevel: number): Model {
  // A rotation of -90 degrees about Y sends outline X to +Z and the plate's depth to -X.
  const m = plate(outline, width, slot, bevel);
  m.rotate(sel.all(), 'y', -90);
  m.translate(sel.all(), [x0 + width, 0, 0]);
  return m;
}

function circle(radius: number, sides: number): P2[] {
  const out: P2[] = [];
  for (let i = 0; i < sides; i++) out.push([Math.cos((i / sides) * Math.PI * 2) * radius, Math.sin((i / sides) * Math.PI * 2) * radius]);
  return out;
}

/** A round bar or tube along a path, capped. */
function tube(points: readonly V3[], radius: number, slot: string, bend?: { radius: number; segments: number }, up?: V3): Model {
  const m = model();
  const pts = points.map(t3);
  m.sweep({
    profile: circle(radius, radius > 0.03 ? 16 : radius > 0.008 ? 10 : 6),
    path: bend === undefined ? pts : path.polyline(pts, bend),
    caps: true,
    sharpAngle: 70,
    material: slot,
    ...(up === undefined ? {} : { up: t3(up) }),
  });
  if (PROJECTED.includes(slot)) m.uv.project({ mode: 'box', scale: 1 });
  return m;
}

/** Hex head, chamfered crown, standing on y = 0 along +Y. */
function boltHead(r: number, h: number): Model {
  const m = model();
  m.revolve({ points: [[r, 0], [r, h * 0.72], [r * 0.8, h], [0, h]], segments: 6, material: STEEL });
  m.uv.project({ mode: 'box', scale: 1 });
  m.markSharp(sel.edges.dihedral('>', 30));
  return m;
}

function bolt(out: Model, r: number, dir: Dir, at: V3): void {
  out.append(orient(boltHead(r, r * 0.9), dir, at));
}

// ---- wheels ------------------------------------------------------------------------------

/**
 * One wheel about +Y, +Y outboard: a square-shouldered tyre with two rows of chevron lugs,
 * a dished rim with its bolt circle, and the hub motor inboard.
 */
function wheel(): Model {
  const m = model();
  const Rw = R.wheelRadius;
  const hw = R.tyreHalf;
  const carcass = Rw - 0.014;
  m.append(
    lathe(
      [
        [0.18, -hw + 0.012, 0],
        [0.25, -hw, 0.02],
        [carcass - 0.014, -hw + 0.004, 0.02],
        [carcass, -hw + 0.03, 0.014],
        [carcass, hw - 0.03, 0.014],
        [carcass - 0.014, hw - 0.004, 0.02],
        [0.25, hw, 0.02],
        [0.18, hw - 0.012, 0],
      ],
      { segments: 40, slot: RUBBER, soften: 0.008 },
    ),
  );
  // Lugs: at angle 0 the tread is at +Z, so a lug is long across Y, thick along Z.
  const lugs = 14;
  for (const [side, turn] of [[-1, 0], [1, 0.5]] as const) {
    const lug = block([0.056, hw * 0.98, 0.045], [0, side * hw * 0.5, carcass + 0.012], RUBBER, 0.007, 1);
    lug.rotate(sel.all(), 'z', side * 24, [0, side * hw * 0.5, carcass]);
    lug.rotate(sel.all(), 'y', (turn * 360) / lugs);
    m.array(lug, { radial: { count: lugs, axis: 'y' } });
  }
  // Shoulder blocks that wrap onto the sidewall between the lugs.
  for (const side of [-1, 1]) {
    const shoulder = block([0.05, 0.03, 0.07], [0, side * (hw - 0.002), carcass - 0.03], RUBBER, 0.006, 1);
    shoulder.rotate(sel.all(), 'y', ((side < 0 ? 0.5 : 0) * 360) / lugs);
    m.array(shoulder, { radial: { count: lugs, axis: 'y' } });
  }
  // Rim: bead seat, a dished disc and a raised hub cap.
  const rim = lathe(
    [
      [0.186, -hw + 0.02, 0],
      [0.192, hw - 0.02, 0.006],
      [0.182, hw - 0.012, 0.006],
      [0.16, hw - 0.05, 0.01],
      [0.058, hw - 0.066, 0.01],
      [0.05, hw - 0.04, 0.006],
      [0.03, hw - 0.034, 0.006],
      [0, hw - 0.034, 0],
    ],
    { segments: 32, slot: FRAME, soften: 0.005 },
  );
  for (let k = 0; k < 6; k++) {
    const a = (k / 6) * Math.PI * 2;
    const head = boltHead(0.011, 0.01);
    head.translate(sel.all(), [Math.sin(a) * 0.092, hw - 0.058, Math.cos(a) * 0.092]);
    rim.append(head);
    // Lightening slots read as dark teardrops between the studs.
    const web = block([0.03, 0.012, 0.05], [Math.sin(a + 0.52) * 0.1, hw - 0.062, Math.cos(a + 0.52) * 0.1], FRAME, 0.004, 1);
    web.rotate(sel.all(), 'y', (a + 0.52) / DEG, [Math.sin(a + 0.52) * 0.1, 0, Math.cos(a + 0.52) * 0.1]);
    rim.append(web);
  }
  m.append(rim);
  // Hub motor inboard of the tyre, finned.
  m.append(
    lathe(
      [
        [0, -hw - 0.11, 0],
        [0.07, -hw - 0.11, 0.008],
        [0.078, -hw - 0.09, 0.006],
        [0.078, -hw - 0.075, 0.003],
        [0.07, -hw - 0.07, 0.003],
        [0.07, -hw - 0.058, 0.003],
        [0.078, -hw - 0.053, 0.003],
        [0.078, -hw - 0.038, 0.003],
        [0.07, -hw - 0.033, 0.003],
        [0.07, -hw - 0.02, 0.003],
        [0.1, -hw - 0.012, 0.006],
        [0.1, -hw + 0.03, 0],
      ],
      { segments: 24, slot: FRAME, soften: 0.004 },
    ),
  );
  return m;
}

// ---- body --------------------------------------------------------------------------------

/** Recess the large flat face that looks along `dir` into a pressed panel. */
function pressPanel(m: Model, dir: Dir, label: string, margin: number, depth: number): void {
  m.try(() => {
    m.inset(sel.facing(dir, 4).largest(), { thickness: margin, region: 'merged', label });
    m.extrude(sel.createdBy(label, 'inner'), { distance: -depth, region: 'merged', label: `${label}-depth` });
  });
}

function body(out: Model): void {
  const top = R.deck;
  // Lower tub: a pressed chassis pan with raked ends, in survey yellow.
  out.append(
    sidePlate(
      [[-0.53, 0.37], [-0.44, 0.27], [0.44, 0.27], [0.53, 0.37], [0.53, 0.5], [-0.53, 0.5]],
      -0.3,
      0.6,
      YELLOW,
      0.014,
    ),
  );
  // Upper shell: white instrument housing, bevelled, with pressed panels on five faces.
  const shell = model();
  shell.box({ size: [R.half * 2, top - 0.49, 1.16], center: [0, (top + 0.49) / 2, 0], material: WHITE });
  shell.bevel(sel.edges.dihedral('>', 80), { width: 0.028, segments: 2 });
  pressPanel(shell, '-z', 'rear', 0.035, 0.009);
  pressPanel(shell, '+z', 'nose', 0.035, 0.009);
  pressPanel(shell, '+x', 'right', 0.04, 0.008);
  pressPanel(shell, '-x', 'left', 0.04, 0.008);
  shell.uv.project({ mode: 'box', scale: 1 });
  out.append(settle(shell));
  // A waist rail where the shell sits on the tub, and corner guards in yellow.
  out.append(block([R.half * 2 + 0.03, 0.035, 1.19], [0, 0.5, 0], TRIM, 0.008));
  for (const sx of [-1, 1])
    for (const sz of [-1, 1]) {
      const guard = block([0.075, top - 0.5, 0.075], [sx * (R.half - 0.02), (top + 0.52) / 2, sz * 0.563], YELLOW, 0.014);
      out.append(guard);
      bolt(out, 0.008, sz > 0 ? '+z' : '-z', [sx * (R.half - 0.02), top - 0.05, sz * 0.6]);
      bolt(out, 0.008, sz > 0 ? '+z' : '-z', [sx * (R.half - 0.02), 0.58, sz * 0.6]);
    }

  // Tail: lamp housings with red lenses, a number plate, a bumper bar on two stays, a tow eye.
  const tail = -0.58 + 0.009;
  for (const sx of [-1, 1]) {
    out.append(block([0.19, 0.062, 0.026], [sx * 0.185, 0.575, tail - 0.012], TRIM, 0.006));
    out.append(block([0.16, 0.034, 0.012], [sx * 0.185, 0.575, tail - 0.03], LIGHT, 0.004, 1));
    out.append(block([0.03, 0.2, 0.05], [sx * 0.22, 0.4, -0.555], TRIM, 0.006));
    for (const dx of [-0.105, 0.105]) bolt(out, 0.006, '-z', [sx * 0.185 + dx, 0.6, tail]);
  }
  out.append(block([0.17, 0.085, 0.008], [0, 0.69, tail - 0.004], YELLOW, 0.003, 1));
  out.append(block([0.2, 0.05, 0.014], [0, 0.575, tail - 0.006], TRIM, 0.004, 1));
  out.append(tube([[-0.34, 0.33, -0.5], [-0.34, 0.33, -0.6], [0.34, 0.33, -0.6], [0.34, 0.33, -0.5]], 0.018, TRIM, { radius: 0.045, segments: 4 }, [0, 1, 0]));
  out.append(lathe([[0.016, 0, 0], [0.032, 0, 0.004], [0.032, 0.014, 0.004], [0.016, 0.014, 0]], { segments: 14, slot: STEEL, dir: '-z', at: [0, 0.4, -0.545] }));

  // Nose: a stereo camera bar and a skid plate.
  out.append(block([0.3, 0.07, 0.06], [0, 0.66, 0.6], TRIM, 0.012));
  for (const sx of [-1, 1]) out.append(lathe([[0, 0, 0], [0.022, 0, 0.003], [0.026, 0.008, 0.003], [0.026, 0.02, 0.003], [0.018, 0.024, 0], [0, 0.02, 0]], { segments: 14, slot: SENSOR, dir: '+z', at: [sx * 0.09, 0.66, 0.628] }));
  out.append(sidePlate([[0.4, 0.26], [0.56, 0.4], [0.57, 0.39], [0.41, 0.245]], -0.26, 0.52, STEEL, 0));

  // Side: an access door with hinges and a latch on the right, a vent grille on the left.
  for (const z of [-0.3, 0.3]) out.append(lathe([[0.009, -0.03, 0], [0.011, -0.028, 0.002], [0.011, 0.028, 0.002], [0.009, 0.03, 0]], { segments: 8, slot: STEEL, at: [R.half - 0.004, 0.7, z], dir: '+z' }));
  out.append(block([0.012, 0.03, 0.07], [R.half - 0.002, 0.585, 0], STEEL, 0.003, 1));
  for (let k = 0; k < 6; k++) out.append(block([0.01, 0.012, 0.42], [-R.half + 0.004, 0.57 + k * 0.03, 0.02], TRIM, 0.003, 1));
}

// ---- running gear ------------------------------------------------------------------------

function runningGear(out: Model): void {
  const y = R.wheelRadius;
  const one = wheel();
  for (const sx of [-1, 1])
    for (const sz of [-1, 1]) {
      const w = model();
      w.append(one);
      // A different clocking on every corner, so the treads do not line up.
      w.rotate(sel.all(), 'y', (sx + 2) * 17 + (sz + 2) * 31);
      out.append(orient(w, sx > 0 ? '+x' : '-x', [sx * R.track, y, sz * R.axle]));
    }
  for (const sx of [-1, 1]) {
    // Rocker: one pressed beam per side from hub to hub, pivoting on the tub.
    const x = sx * (R.track - R.tyreHalf - 0.085);
    const beam = sidePlate(
      [[-0.5, 0.2], [-0.36, 0.2], [-0.12, 0.345], [0.12, 0.345], [0.36, 0.2], [0.5, 0.2], [0.5, 0.3], [0.16, 0.46], [-0.16, 0.46], [-0.5, 0.3]],
      x - 0.02,
      0.04,
      FRAME,
      0.01,
    );
    out.append(beam);
    // Pivot boss on the tub with its cap screws, and a damper from the beam up to the shell.
    out.append(lathe([[0, 0, 0], [0.05, 0, 0.004], [0.05, 0.03, 0.006], [0.03, 0.045, 0.006], [0, 0.045, 0]], { segments: 20, slot: FRAME, dir: sx > 0 ? '+x' : '-x', at: [x + sx * 0.02, 0.405, 0] }));
    out.append(lathe([[0.03, 0, 0], [0.03, 0.06, 0]], { segments: 14, slot: STEEL, dir: sx > 0 ? '-x' : '+x', at: [x - sx * 0.02, 0.405, 0] }));
    for (const sz of [-1, 1]) {
      out.append(tube([[x - sx * 0.035, 0.31, sz * 0.25], [x - sx * 0.035, 0.47, sz * 0.36]], 0.016, STEEL));
      out.append(tube([[x - sx * 0.035, 0.29, sz * 0.236], [x - sx * 0.035, 0.4, sz * 0.312]], 0.024, FRAME));
    }
    // Mudguards: a short strip of sheet over the top of each wheel, so the tyres show.
    for (const sz of [-1, 1]) {
      const arc: P2[] = [];
      const r0 = R.wheelRadius + 0.06;
      for (let i = 0; i <= 10; i++) {
        const a = (64 + (i / 10) * 52) * DEG;
        arc.push([Math.cos(a) * r0 * sz, Math.sin(a) * r0]);
      }
      for (let i = 10; i >= 0; i--) {
        const a = (64 + (i / 10) * 52) * DEG;
        arc.push([Math.cos(a) * (r0 + 0.012) * sz, Math.sin(a) * (r0 + 0.012)]);
      }
      const guard = sidePlate(arc, sx * R.track - R.tyreHalf - 0.01, R.tyreHalf * 2 + 0.02, YELLOW, 0);
      guard.translate(sel.all(), [0, y, sz * R.axle]);
      out.append(guard);
      out.append(tube([[sx * (R.half - 0.01), 0.52, sz * R.axle], [sx * (R.track - 0.02), y + r0 + 0.004, sz * R.axle]], 0.009, TRIM));
    }
  }
}

// ---- deck: rack, cases, mast -------------------------------------------------------------

function deck(out: Model): void {
  const top = R.deck;
  // Roof rack: two side rails on four posts and three cross bars.
  for (const sx of [-1, 1]) {
    out.append(tube([[sx * 0.31, top - 0.01, -0.5], [sx * 0.31, top + 0.07, -0.5], [sx * 0.31, top + 0.07, 0.5], [sx * 0.31, top - 0.01, 0.5]], 0.011, TRIM, { radius: 0.035, segments: 4 }, [1, 0, 0]));
    for (const z of [-0.18, 0.18]) out.append(tube([[sx * 0.31, top - 0.01, z], [sx * 0.31, top + 0.07, z]], 0.009, TRIM, undefined, [1, 0, 0]));
  }
  for (const z of [-0.5 + 0.035, 0.02, 0.5 - 0.035]) out.append(tube([[-0.31, top + 0.07, z], [0.31, top + 0.07, z]], 0.009, TRIM));

  // Equipment case strapped to the rear of the deck: tub, ribbed lid, latches, handle.
  const cx = 0.07;
  const cz = -0.3;
  out.append(block([0.42, 0.11, 0.33], [cx, top + 0.058, cz], CASE, 0.016));
  out.append(block([0.435, 0.058, 0.345], [cx, top + 0.145, cz], CASE, 0.018));
  for (const dx of [-0.13, 0, 0.13]) out.append(block([0.05, 0.012, 0.3], [cx + dx, top + 0.178, cz], CASE, 0.005, 1));
  for (const dx of [-0.12, 0.12]) {
    out.append(block([0.045, 0.06, 0.012], [cx + dx, top + 0.112, cz - 0.172], STEEL, 0.003, 1));
    out.append(block([0.03, 0.02, 0.016], [cx + dx, top + 0.095, cz - 0.176], STEEL, 0.003, 1));
  }
  out.append(tube([[cx - 0.06, top + 0.05, cz - 0.167], [cx - 0.06, top + 0.05, cz - 0.195], [cx + 0.06, top + 0.05, cz - 0.195], [cx + 0.06, top + 0.05, cz - 0.167]], 0.007, TRIM, { radius: 0.012, segments: 3 }, [0, 1, 0]));
  // Two webbing straps over the case.
  for (const dx of [-0.07, 0.2]) out.append(block([0.03, 0.006, 0.36], [cx + dx - 0.065, top + 0.177, cz], TRIM, 0));

  // Electronics box forward of it, with a finned heat sink and a beacon stub.
  out.append(block([0.3, 0.085, 0.3], [0.1, top + 0.045, 0.24], WHITE, 0.014));
  for (let k = 0; k < 7; k++) out.append(block([0.22, 0.02, 0.008], [0.1, top + 0.097, 0.13 + k * 0.036], TRIM, 0));
  out.append(lathe([[0.022, 0, 0], [0.022, 0.02, 0.003], [0.016, 0.026, 0.003], [0.016, 0.05, 0.004], [0, 0.058, 0]], { segments: 12, slot: YELLOW, at: [0.21, top + 0.087, 0.36] }));

  // Mast: bolted foot, lower tube with a clamp, the scanner drum, the upper tube and the antenna dish.
  const mx = -0.19;
  const mz = 0.06;
  const foot = lathe([[0.075, 0, 0], [0.075, 0.014, 0.004], [0.046, 0.02, 0.006], [0.04, 0.085, 0.006], [0.03, 0.095, 0]], { segments: 20, slot: TRIM, soften: 0.004 });
  for (let k = 0; k < 4; k++) {
    const a = (k / 4) * Math.PI * 2 + 0.78;
    const head = boltHead(0.009, 0.008);
    head.translate(sel.all(), [Math.sin(a) * 0.06, 0.014, Math.cos(a) * 0.06]);
    foot.append(head);
  }
  foot.translate(sel.all(), [mx, top, mz]);
  out.append(foot);
  // The scanner stands high under the dome, where the concept shows a blue drum.
  const drum = 1.3;
  out.append(tube([[mx, top + 0.08, mz], [mx, drum, mz]], 0.034, STEEL, undefined, [1, 0, 0]));
  out.append(lathe([[0.034, -0.02, 0], [0.046, -0.02, 0.003], [0.046, 0.02, 0.003], [0.034, 0.02, 0]], { segments: 14, slot: TRIM, at: [mx, 1.06, mz] }));
  // A stay from the deck to the clamp.
  out.append(tube([[mx + 0.2, top, mz - 0.16], [mx + 0.04, 1.06, mz - 0.02]], 0.01, STEEL));
  // Scanner: a black base, a blue window band, a cap with a cable gland.
  out.append(lathe([[0, 0, 0], [0.08, 0, 0.004], [0.096, 0.012, 0.004], [0.096, 0.04, 0.003], [0.09, 0.044, 0]], { segments: 32, slot: TRIM, at: [mx, drum, mz], soften: 0.003 }));
  out.append(lathe([[0.09, 0.044, 0], [0.093, 0.058, 0], [0.093, 0.122, 0], [0.09, 0.136, 0]], { segments: 32, slot: SENSOR, at: [mx, drum, mz] }));
  out.append(lathe([[0.09, 0.136, 0], [0.096, 0.14, 0.003], [0.096, 0.165, 0.005], [0.07, 0.176, 0.006], [0.02, 0.176, 0]], { segments: 32, slot: TRIM, at: [mx, drum, mz], soften: 0.003 }));
  out.append(tube([[mx, drum + 0.17, mz], [mx, R.mastTop - 0.07, mz]], 0.022, STEEL, undefined, [1, 0, 0]));
  out.append(
    lathe(
      [
        [0.022, -0.012, 0],
        [0.06, -0.012, 0.004],
        [0.16, 0.01, 0.01],
        [0.176, 0.03, 0.012],
        [0.172, 0.054, 0.012],
        [0.14, 0.088, 0.016],
        [0.07, 0.106, 0.014],
        [0, 0.11, 0],
      ],
      { segments: 32, slot: WHITE, at: [mx, R.mastTop - 0.08, mz], soften: 0.006 },
    ),
  );
  // Cable from the scanner down the mast and across the deck into the electronics box.
  out.append(tube([[mx + 0.03, drum - 0.005, mz + 0.02], [mx + 0.038, top + 0.2, mz + 0.03], [mx + 0.06, top + 0.03, mz + 0.06], [0.0, top + 0.03, 0.2]], 0.007, RUBBER, { radius: 0.03, segments: 4 }, [1, 0, 0]));
  // Whip antennas on sprung bases at the rear corners.
  for (const [ax, az, lean] of [[0.3, -0.47, 0.03], [-0.3, -0.42, -0.02]] as const) {
    out.append(lathe([[0.016, 0, 0], [0.016, 0.02, 0.003], [0.011, 0.024, 0.002], [0.011, 0.06, 0.002], [0.006, 0.066, 0]], { segments: 10, slot: TRIM, at: [ax, top, az], soften: 0.002 }));
    out.append(tube([[ax, top + 0.06, az], [ax + lean, top + 0.66, az - 0.02]], 0.0035, STEEL));
  }
}

// ---- assembly ----------------------------------------------------------------------------

const slotFaces = (slots: readonly string[]) => {
  let s = sel.material(slots[0] as string);
  for (const slot of slots.slice(1)) s = s.or(sel.material(slot));
  return s;
};

/** The whole rover as one session; atlas faces still carry per-part charts in metres. */
export function buildRover(): Model {
  const m = model();
  body(m);
  runningGear(m);
  deck(m);
  return m;
}

type Rgb = readonly [number, number, number];
const PAINT: Readonly<Record<string, Rgb>> = { [WHITE]: [0.66, 0.65, 0.6], [YELLOW]: [0.6, 0.36, 0.022], [CASE]: [0.05, 0.057, 0.05], [TRIM]: [0.022, 0.022, 0.024] };
const GEAR: Readonly<Record<string, Rgb>> = { [RUBBER]: [0.016, 0.016, 0.017], [FRAME]: [0.045, 0.047, 0.05] };

export interface RoverOptions {
  /** Size of the body atlas; the running gear takes half of it. */
  readonly atlas?: number;
  readonly onStage?: (stage: string) => void;
}

/** Output keys of `roverAssetsResult`, for the Pack that publishes them as cook sources. */
export const ROVER_OUTPUT_KEYS: readonly string[] = [
  'mesh/rover',
  ...['body', 'gear', 'steel'].flatMap((set) => ['albedo', 'normal', 'orm'].map((map) => `texture/rover/${set}-${map}`)),
  ...[WHITE, YELLOW, CASE, TRIM, RUBBER, FRAME, STEEL, LIGHT, SENSOR].map((slot) => `material/rover-${slot}`),
].sort();

/** The rover and everything it needs: `mesh/rover`, `texture/rover/<set>-<map>`, `material/rover-<slot>`. */
export function roverAssetsResult(
  guid: (key: string) => AssetGuidValue,
  text: (key: string) => string,
  options: RoverOptions = {},
): Result<Record<string, Asset>, { readonly code: string; readonly expected: string }> {
  const atlas = options.atlas ?? 2048;
  const stage = options.onStage ?? (() => undefined);
  stage('geometry');
  const m = buildRover();
  stage('pack');
  const sets = [
    { name: 'body', slots: Object.keys(PAINT), size: atlas },
    { name: 'gear', slots: Object.keys(GEAR), size: atlas / 2 },
  ] as const;
  const densities = sets.map((set) => {
    const packed = m.uv.pack({ faces: slotFaces(set.slots), resolution: set.size, padding: 6 });
    const metrics = (packed.diagnostics ?? []).map((d) => (d.detail as { metrics?: { texelsPerMeter?: number } } | undefined)?.metrics?.texelsPerMeter);
    return metrics.find((v) => v !== undefined) ?? set.size / 3;
  });
  stage('export');
  const finished = m.finish({ key: 'rover', normals: NORMALS });
  if (!finished.ok) return finished;
  const exported = finished.value['mesh/rover'] as MeshAsset;
  const out: Record<string, Asset> = {};
  const publish = (name: string, textures: SurfaceTextures, slots: readonly string[], triplanar?: { space: 'object'; scale: number; sharpness: number }) => {
    out[`texture/rover/${name}-albedo`] = textures.baseColor;
    out[`texture/rover/${name}-normal`] = textures.normal;
    out[`texture/rover/${name}-orm`] = textures.orm;
    for (const slot of slots) {
      out[`material/rover-${slot}`] = Materials.standard({
        baseColor: [1, 1, 1, 1],
        baseColorTexture: text(`texture/rover/${name}-albedo`),
        normalTexture: text(`texture/rover/${name}-normal`),
        metallicRoughnessTexture: text(`texture/rover/${name}-orm`),
        ...(triplanar === undefined ? { occlusionTexture: text(`texture/rover/${name}-orm`) } : { triplanar }),
        metallic: 1,
        roughness: 1,
      });
    }
  };
  stage('surface body');
  const paint = composeSurface((s) => roverPaint(s, m, { size: sets[0].size, paint: PAINT, bars: [TRIM], density: densities[0] as number, seed: 2100 }));
  if (!paint.ok) return paint;
  publish('body', paint.value, sets[0].slots);
  stage('surface gear');
  const gear = composeSurface((s) => roverRubber(s, m, { size: sets[1].size, base: GEAR, density: densities[1] as number, seed: 2300 }));
  if (!gear.ok) return gear;
  publish('gear', gear.value, sets[1].slots);
  stage('surface steel');
  const steel = composeSurface((s) => roverSteel(s));
  if (!steel.ok) return steel;
  publish('steel', steel.value, [STEEL], { space: 'object', scale: 1 / 0.18, sharpness: 6 });
  // Lamps and lenses are plain: a lit red bar, and dark glass that mirrors the sky.
  out[`material/rover-${LIGHT}`] = Materials.standard({ baseColor: [0.5, 0.02, 0.012, 1], emissive: [1, 0.06, 0.03], emissiveIntensity: 9, metallic: 0, roughness: 0.3 });
  // The lidar window reads blue from across the track, as in the concept.
  out[`material/rover-${SENSOR}`] = Materials.standard({ baseColor: [0.025, 0.14, 0.5, 1], metallic: 0, roughness: 0.22 });
  out['mesh/rover'] = {
    ...exported,
    materialSlots: (exported.materialSlots ?? []).map((slot) => ({
      slotName: slot.slotName,
      sourceKey: `highlands:rover:${slot.slotName}`,
      defaultMaterial: guid(`material/rover-${slot.slotName}`),
    })),
  };
  stage('done');
  return ok(out);
}

/**
 * The build as a deferred job, cooked off the Pack build's clock: rover.pack.ts publishes
 * `assetsJobSources(ROVER_JOB, ...)` and the build plugin registers the job's cooker.
 */
export const ROVER_JOB: AssetsJob<{ readonly atlas: number }> = {
  kind: 'assets',
  name: 'highlands-rover',
  // The build calls helpers in this module: hash the module, not only `build`'s text.
  fingerprint: moduleDigest(import.meta.url),
  build: ({ atlas }, { packageId }) =>
    roverAssetsResult(
      (key) => AssetGuid.derive(packageId, key),
      (key) => AssetGuid.format(AssetGuid.derive(packageId, key)),
      { atlas },
    ),
};
