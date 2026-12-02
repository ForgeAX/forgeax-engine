// The hall's own geometry, built with modelling sessions: structure, services, gallery,
// control room and fittings. Metres, Y up; every mesh keeps the origin the scene places it by.
//
// All hall materials are triplanar in object space or untextured, so charts are plain box
// projections in metres. Only the two emissive panes carry a picture and take 0..1 face UVs.
import { type EdgeSelector, type Model, type ModelingError, model, path, sel } from '@forgeax/engine/modeling';
import type { AssetGuid as AssetGuidValue, MeshAsset } from '@forgeax/engine/types';
import { ok, type Result } from '@forgeax/engine/types';
import { BAY, HALL, PIER, PIER_LINE_X, WET_STRIP, WINDOW, WINDOWS, windowOpenings } from './layout.ts';

type P2 = readonly [number, number];
type V3 = readonly [number, number, number];
type Dir = '+x' | '-x' | '+y' | '-y' | '+z' | '-z';

const STEEL = 'material/steel';
const GREEN = 'material/paint-green';
const YELLOW = 'material/paint-yellow';
const GRATE = 'material/grate';
const PANEL = 'material/panel';
const LAMP = 'material/lamp';
const SCREEN = 'material/screen';
const AMBER = 'material/screen-amber';
const CONCRETE = 'material/concrete';
const CONCRETE_FLAT = 'material/concrete-flat';

/** Large faces stay flat; chamfers carry the turn between them. */
const NORMALS = { mode: 'weighted', bevelBorrow: 60 } as const;
const DEG = Math.PI / 180;
const t3 = (v: V3): [number, number, number] => [v[0], v[1], v[2]];

/** Which arrises of a part are free to be chamfered; the rest butt against other structure. */
interface Arrises {
  readonly key: string;
  readonly edges: () => EdgeSelector;
}
const VERTICAL: Arrises = { key: 'y', edges: () => sel.edges.parallel('y') };
const UNDER_ALONG_X: Arrises = { key: 'ux', edges: () => sel.facing('-y', 5).toEdges('touching').and(sel.edges.parallel('x')) };
const UNDER_ALONG_Z: Arrises = { key: 'uz', edges: () => sel.facing('-y', 5).toEdges('touching').and(sel.edges.parallel('z')) };

function circle(radius: number, sides: number): P2[] {
  const out: P2[] = [];
  for (let i = 0; i < sides; i++) out.push([Math.cos((i / sides) * Math.PI * 2) * radius, Math.sin((i / sides) * Math.PI * 2) * radius]);
  return out;
}

/** Points of an arc in the XY plane about `c`, from angle `a0` to `a1` in degrees. */
function arc(c: P2, radius: number, a0: number, a1: number, segments: number): P2[] {
  const out: P2[] = [];
  for (let i = 0; i <= segments; i++) {
    const a = (a0 + ((a1 - a0) * i) / segments) * DEG;
    out.push([c[0] + Math.cos(a) * radius, c[1] + Math.sin(a) * radius]);
  }
  return out;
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

interface LatheOptions {
  readonly segments: number;
  readonly dir?: Dir;
  readonly at?: V3;
  /** Flats stay flats: a hex head or nut. */
  readonly facet?: boolean;
}

interface RodOptions {
  readonly sides?: number;
  readonly caps?: boolean;
  readonly bend?: { readonly radius: number; readonly segments: number };
}

interface PrismOptions {
  readonly holes?: readonly (readonly P2[])[];
  readonly only?: Arrises;
  /** Names the faces for `sel.createdBy(label, role)`. */
  readonly label?: string;
}

const warnings: string[] = [];
/** Clamped chamfers and other operator warnings of the last build, for the lab script. */
export const hallModelWarnings = (): readonly string[] => warnings;

/**
 * One mesh under construction. Boxes and prisms name the chamfer their free arrises take;
 * `close` cuts every chamfer of one width in a single bevel, then hardens only real breaks.
 */
class Assembly {
  readonly m = model();
  private readonly chamfers = new Map<string, { width: number; only?: Arrises }>();

  private arris(mm: number, only?: Arrises): string | undefined {
    if (mm <= 0) return undefined;
    const tag = `arris:${mm}${only === undefined ? '' : `:${only.key}`}`;
    this.chamfers.set(tag, { width: mm / 1000, ...(only === undefined ? {} : { only }) });
    return tag;
  }

  /** An axis-aligned block with `mm` chamfers on its arrises (all of them, or `only` some). */
  box(size: V3, center: V3, slot: string, mm = 0, only?: Arrises): this {
    const tag = this.arris(mm, only);
    this.m.box({ size: t3(size), center: t3(center), material: slot, ...(tag === undefined ? {} : { tag }) });
    return this;
  }

  /** An XY outline extruded from z = 0 to `depth`, then placed by `place`. */
  prism(outline: readonly P2[], depth: number, slot: string, mm: number, place?: (p: Model) => void, o: PrismOptions = {}): this {
    const tag = this.arris(mm, o.only);
    const p = model();
    p.extrudePolygon({
      points: outline,
      depth,
      material: slot,
      ...(o.holes === undefined ? {} : { holes: o.holes }),
      ...(o.label === undefined ? {} : { label: o.label }),
      ...(tag === undefined ? {} : { tag }),
    });
    place?.(p);
    this.m.append(p);
    return this;
  }

  /** A round bar or pipe along a path. */
  rod(points: readonly V3[], radius: number, slot: string, o: RodOptions = {}): this {
    const a = points[0] as V3;
    const b = points[1] as V3;
    const upright = Math.abs(b[1] - a[1]) > 0.9 * Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    const pts = points.map(t3);
    this.m.sweep({
      profile: circle(radius, o.sides ?? 8),
      path: o.bend === undefined ? pts : path.polyline(pts, o.bend),
      caps: o.caps ?? true,
      // The section is a circle: only its ends and real kinks in the path are edges.
      sharpAngle: 70,
      material: slot,
      ...(upright ? { up: [1, 0, 0] as [number, number, number] } : {}),
    });
    return this;
  }

  /** A turned part: a `[radius, along]` profile about +Y, then aimed along `dir` at `at`. */
  lathe(points: readonly P2[], slot: string, o: LatheOptions): this {
    const p = model();
    p.revolve({ points, segments: o.segments, material: slot });
    if (o.facet === true) p.markSharp(sel.edges.dihedral('>', 30));
    this.m.append(orient(p, o.dir ?? '+y', o.at ?? [0, 0, 0]));
    return this;
  }

  /** Another closed assembly, optionally moved or repeated along a line. */
  add(part: Assembly | Model, at: V3 = [0, 0, 0], repeat?: { readonly count: number; readonly offset: V3 }): this {
    const p = part instanceof Assembly ? part.close() : part;
    if (at[0] !== 0 || at[1] !== 0 || at[2] !== 0) p.translate(sel.all(), t3(at));
    if (repeat === undefined) this.m.append(p);
    else this.m.array(p, { linear: { count: repeat.count, offset: t3(repeat.offset) } });
    return this;
  }

  /** Copies of a part about +Y. */
  ring(part: Assembly | Model, count: number): this {
    this.m.array(part instanceof Assembly ? part.close() : part, { radial: { count, axis: 'y' } });
    return this;
  }

  close(): Model {
    const m = this.m;
    for (const [tag, { width, only }] of this.chamfers) {
      const own = sel.tag(tag).toEdges('contained');
      // Prism caps arrive with hard rims; a chamfer must stay smooth-connected to its faces.
      m.markSharp(own, false);
      const corners = own.and(sel.edges.dihedral('>', 80));
      const edges = only === undefined ? corners : corners.and(only.edges());
      if (m.count(edges) === 0) continue;
      const report = m.bevel(edges, { width, segments: 1 });
      // Parts of one assembly run through each other by design (a transom through its mullions),
      // which the bevel reports as a crossing; a clamped width is the warning worth keeping.
      for (const d of report.diagnostics ?? []) if (d.severity === 'warn' && !d.message.includes('self-intersects')) warnings.push(`${tag}: ${d.message}`);
    }
    this.chamfers.clear();
    const hard = sel.edges.dihedral('>', 65);
    if (m.count(hard) > 0) m.markSharp(hard);
    return m;
  }
}

/** A hex bolt head standing on y = 0. */
function boltHead(a: Assembly, r: number, dir: Dir, at: V3): void {
  a.lathe([[r, 0], [r, r * 0.55], [r * 0.8, r * 0.75], [0, r * 0.75]], STEEL, { segments: 6, facet: true, dir, at });
}

/** A threaded sleeve joining two lengths of conduit, centred on `at`. */
function coupling(radius: number, length: number, segments: number, slot: string, dir: Dir, at: V3): Assembly {
  const h = length / 2;
  const lip = Math.min(0.012, length * 0.15);
  return new Assembly().lathe([[radius * 0.8, -h], [radius, -h + lip], [radius, h - lip], [radius * 0.8, h]], slot, { segments, dir, at });
}

/** A flat bar along x with its two `up`-side arrises chamfered: a tray rung or a grating rod. */
function crossBar(length: number, depth: number, height: number, chamfer: number, slot: string, chamferTop: boolean): Assembly {
  const w = depth / 2;
  const c = chamfer;
  const outline: P2[] = chamferTop
    ? [[-w, 0], [w, 0], [w, height - c], [w - c, height], [-w + c, height], [-w, height - c]]
    : [[-w, c], [-w + c, 0], [w - c, 0], [w, c], [w, height], [-w, height]];
  return new Assembly().prism(outline, length, slot, 0, (p) => {
    p.translate(sel.all(), [0, 0, -length / 2]);
    p.rotate(sel.all(), 'y', 90);
  });
}

// ---- fittings -------------------------------------------------------------------------------

/**
 * A pendant lamp, origin at the centre of the shade's rim: ceiling rose, drop rod, gland,
 * a spun enamel shade with a rolled rim, a well glass and a wire guard of bent bars.
 */
function pendant(): Assembly {
  const a = new Assembly();
  const top = HALL.height - HALL.lampY;
  a.lathe([[0.02, top - 0.15], [0.06, top - 0.11], [0.085, top - 0.03], [0.085, top]], STEEL, { segments: 12 });
  a.rod([[0, 0.85, 0], [0, top - 0.12, 0]], 0.02, STEEL, { sides: 8, caps: false });
  // Gland: a stepped body with a hex lock ring, closing the shade's neck.
  a.lathe([[0.078, 0.6], [0.078, 0.655], [0.05, 0.7], [0.05, 0.775], [0.034, 0.79], [0.034, 0.85], [0.02, 0.87]], STEEL, { segments: 12 });
  a.lathe([[0.04, 0.715], [0.064, 0.715], [0.064, 0.75], [0.04, 0.75]], STEEL, { segments: 6, facet: true });
  // Shade: outside from the rolled rim up to the neck, then back down the inside.
  const bead: P2 = [0.512, 0.018];
  a.lathe(
    [
      ...arc(bead, 0.018, -90, 45, 3),
      [0.516, 0.06],
      [0.5, 0.2],
      [0.42, 0.38],
      [0.3, 0.52],
      [0.16, 0.6],
      [0.075, 0.625],
      [0.07, 0.619],
      [0.158, 0.594],
      [0.296, 0.514],
      [0.415, 0.376],
      [0.494, 0.2],
      [0.509, 0.06],
      ...arc(bead, 0.018, 135, 225, 2),
      [bead[0], 0],
    ],
    STEEL,
    { segments: 24 },
  );
  // Lampholder inside the shade, and the well glass under it.
  a.lathe([[0.125, -0.005], [0.14, 0.0], [0.14, 0.05], [0.09, 0.1], [0.06, 0.25], [0.06, 0.6]], STEEL, { segments: 12 });
  a.lathe([[0, -0.34], [0.05, -0.335], [0.11, -0.3], [0.155, -0.23], [0.17, -0.15], [0.16, -0.06], [0.13, 0], [0.125, 0.02]], LAMP, { segments: 16 });
  // Guard: three hoops and eight bars bent from the rim to a boss under the glass.
  for (const [radius, y] of [[0.47, 0.012], [0.306, -0.12], [0.206, -0.3]] as const) {
    const hoop = model();
    hoop.torus({ radius, tube: 0.006, radialSegments: 5, tubularSegments: 20, material: STEEL });
    hoop.rotate(sel.all(), 'x', 90);
    hoop.translate(sel.all(), [0, y, 0]);
    a.add(hoop);
  }
  const bar = new Assembly().rod([[0.476, 0.012, 0], [0.37, -0.03, 0], [0.212, -0.3, 0], [0.02, -0.372, 0]], 0.006, STEEL, {
    sides: 5,
    caps: false,
    bend: { radius: 0.04, segments: 3 },
  });
  a.ring(bar, 8);
  a.lathe([[0, -0.384], [0.03, -0.38], [0.034, -0.37], [0.03, -0.36], [0, -0.358]], STEEL, { segments: 8 });
  return a;
}

/** Conduits and a header pipe that run the length of one bay along a wall. */
function wallRun(): Assembly {
  const a = new Assembly();
  const conduits = [3.0, 3.25, 3.5];
  for (const [i, y] of conduits.entries()) {
    a.rod([[0, y, -BAY / 2], [0, y, BAY / 2]], 0.06, STEEL, { sides: 10 });
    a.add(coupling(0.072, 0.14, 10, STEEL, '+z', [0, y, -1.8 + i * 1.6]));
  }
  for (const z of [-BAY / 2 + 1, BAY / 2 - 1]) a.box([0.08, 0.75, 0.12], [0.02, 3.25, z], STEEL, 6);
  // A junction box at hand height with its lid, hinge side and a conduit up into the run;
  // two drops off the run into the floor duct beside it.
  a.box([0.24, 0.9, 0.7], [-0.04, 1.75, 1.4], STEEL, 8);
  a.box([0.02, 0.8, 0.6], [-0.17, 1.75, 1.4], STEEL, 3);
  a.box([0.03, 0.1, 0.05], [-0.19, 1.75, 1.66], STEEL, 4);
  a.rod([[-0.04, 2.2, 1.4], [-0.04, 3.0, 1.4]], 0.04, STEEL, { sides: 8 });
  for (const z of [2.0, 2.15]) a.rod([[-0.02, 0, z], [-0.02, 3.25, z]], 0.03, STEEL, { sides: 8 });
  for (const y of [0.8, 1.8, 2.7]) a.box([0.05, 0.05, 0.3], [-0.01, y, 2.075], STEEL, 4);
  // A second, smaller isolator box high up by the header.
  a.box([0.2, 0.5, 0.45], [-0.03, 5.6, -2.6], STEEL, 6);
  a.rod([[-0.03, 3.5, -2.6], [-0.03, 5.35, -2.6]], 0.035, STEEL, { sides: 8 });
  a.rod([[-0.03, 5.85, -2.6], [-0.03, HALL.height - 2.6, -2.6]], 0.035, STEEL, { sides: 8 });
  a.rod([[0.35, HALL.height - 2.6, -BAY / 2], [0.35, HALL.height - 2.6, BAY / 2]], 0.42, GREEN, { sides: 24 });
  // A second, lower bank: a rusted water main on stand-off brackets and two cable conduits.
  a.rod([[-0.24, 2.35, -BAY / 2], [-0.24, 2.35, BAY / 2]], 0.11, GREEN, { sides: 16 });
  for (const z of [-BAY / 2 + 2.5, BAY / 2 - 2.5]) a.box([0.36, 0.06, 0.08], [-0.16, 2.21, z], STEEL, 4);
  for (const y of [4.3, 4.55]) {
    a.rod([[0, y, -BAY / 2], [0, y, BAY / 2]], 0.045, STEEL, { sides: 10 });
    a.add(coupling(0.055, 0.12, 10, STEEL, '+z', [0, y, -0.6 + y]));
  }
  // A distribution board at chest height catching the lamps: body, door, hinges, handle,
  // a gland plate below and conduits rising into the banks above.
  a.box([0.32, 1.4, 1.1], [-0.16, 1.55, -1.6], STEEL, 10);
  a.box([0.02, 1.28, 0.98], [-0.33, 1.55, -1.6], STEEL, 4);
  for (const y of [1.05, 2.05]) a.box([0.04, 0.12, 0.04], [-0.34, y, -2.1], STEEL, 4);
  a.box([0.05, 0.2, 0.05], [-0.36, 1.55, -1.18], STEEL, 4);
  a.box([0.3, 0.06, 0.8], [-0.16, 0.82, -1.6], STEEL, 4);
  for (const z of [-1.9, -1.6, -1.3]) a.rod([[-0.06, 2.25, z], [-0.06, 4.6, z]], 0.03, STEEL, { sides: 8 });
  return a;
}

/**
 * A gallery bay, origin on the wall face at floor level: chequer deck panels on two channel
 * stringers and three joists, each joist carried by a raking strut off a bolted wall shoe;
 * kick plate, and ball-jointed handrail standards on base plates.
 */
function gallery(): Assembly {
  const a = new Assembly();
  const top = 6.46;
  const under = top - 0.04;
  const foot = under - 0.2;
  for (let i = 0; i < 5; i++) a.box([2.8, 0.04, BAY / 5], [1.4, top - 0.02, -BAY / 2 + (i + 0.5) * (BAY / 5)], STEEL, 4);
  // Channel stringers: webs out, flanges toward each other.
  const channel = (web: number, toe: number): P2[] => [
    [web, foot],
    [web, under],
    [toe, under],
    [toe, under - 0.012],
    [web + Math.sign(toe - web) * 0.012, under - 0.012],
    [web + Math.sign(toe - web) * 0.012, foot + 0.012],
    [toe, foot + 0.012],
    [toe, foot],
  ];
  const alongBay = (p: Model) => p.translate(sel.all(), [0, 0, -BAY / 2]);
  a.prism(channel(2.8, 2.725), BAY, STEEL, 3, alongBay);
  a.prism(channel(0, 0.075), BAY, STEEL, 3, alongBay);
  for (const z of [-BAY / 2 + 0.6, 0, BAY / 2 - 0.6]) {
    a.box([2.776, 0.2, 0.1], [1.4, under - 0.1, z], STEEL, 5);
    // Raking strut from the wall shoe to the joist's outer third.
    const strut = new Assembly().box([Math.hypot(2.5, 1.8), 0.1, 0.08], [0, 0, 0], STEEL, 5).close();
    strut.rotate(sel.all(), 'z', Math.atan2(1.8, 2.5) / DEG);
    a.add(strut, [1.35, foot - 0.92, z]);
    a.box([0.016, 0.34, 0.22], [0.008, foot - 1.78, z], STEEL, 3);
    for (const dy of [-0.12, 0.12]) for (const dz of [-0.075, 0.075]) boltHead(a, 0.016, '+x', [0.016, foot - 1.78 + dy, z + dz]);
  }
  a.box([0.01, 0.15, BAY], [2.775, top + 0.075, 0], STEEL, 2.5);
  for (const y of [top + 0.54, top + 1.04]) a.rod([[2.72, y, -BAY / 2], [2.72, y, BAY / 2]], 0.024, YELLOW, { sides: 8 });
  // Standards sit inside the bay, so neighbouring bays never double one up.
  const standard = new Assembly();
  standard.box([0.12, 0.012, 0.1], [2.71, top + 0.006, 0], YELLOW, 3);
  standard.rod([[2.72, top + 0.01, 0], [2.72, top + 1.04, 0]], 0.024, YELLOW, { sides: 8, caps: false });
  for (const y of [top + 0.54, top + 1.04]) standard.m.sphere({ radius: 0.04, widthSegments: 8, heightSegments: 4, center: [2.72, y, 0], material: YELLOW });
  a.add(standard, [0, 0, -BAY / 2 + BAY / 12], { count: 6, offset: [0, 0, BAY / 6] });
  return a;
}

/**
 * The access ladder from the floor to the gallery deck: flat-bar stiles that run on past the
 * deck as a walk-through, round rungs, base plates and stand-offs to the gallery stringer.
 */
function ladder(): Assembly {
  const a = new Assembly();
  for (const z of [-0.3, 0.3]) {
    a.box([0.065, 7.6, 0.012], [0, 3.8, z], YELLOW, 3);
    a.box([0.14, 0.012, 0.08], [0, 0.006, z], YELLOW, 3);
    a.box([0.09, 0.06, 0.012], [-0.075, 6.32, z], YELLOW, 3);
  }
  const rung = new Assembly().rod([[0, 0.3, -0.3], [0, 0.3, 0.3]], 0.0125, YELLOW, { sides: 8, caps: false });
  a.add(rung, [0, 0, 0], { count: 24, offset: [0, 0.3, 0] });
  return a;
}

/** A gallery window: a plain steel frame round the opening, no glazing bars across the view. */
function galleryWindow(): Assembly {
  const a = new Assembly();
  const w = WINDOW.width;
  const h = WINDOW.high - WINDOW.low;
  for (const z of [-w / 2, w / 2]) a.box([0.14, h + 0.2, 0.12], [0.05, 0, z], STEEL, 6);
  for (const y of [-h / 2, h / 2]) a.box([0.14, 0.12, w + 0.12], [0.05, y, 0], STEEL, 6);
  return a;
}

/** Overhead services for one bay: a ventilation duct with flanged joints and hangers, and a tray. */
function services(): Assembly {
  const a = new Assembly();
  a.rod([[0, 0, -BAY / 2], [0, 0, BAY / 2]], 0.42, STEEL, { sides: 20 });
  for (const z of [-BAY / 2 + 0.3, 0, BAY / 2 - 0.3])
    a.lathe([[0.42, -0.05], [0.462, -0.05], [0.47, -0.042], [0.47, 0.042], [0.462, 0.05], [0.42, 0.05]], STEEL, { segments: 20, dir: '+z', at: [0, 0, z] });
  for (const z of [-BAY / 4, BAY / 4]) for (const x of [-0.4, 0.4]) a.rod([[x, 0, z], [x, 1.5, z]], 0.015, STEEL, { sides: 6 });
  a.box([0.6, 0.08, BAY], [3.2, 0.3, 0], STEEL, 6);
  for (const x of [2.9, 3.5]) a.box([0.03, 0.14, BAY], [x, 0.36, 0], STEEL, 4);
  return a;
}

/** An electrical cabinet: two door leaves on a centre post, handle, louvres, a glanded conduit. */
function cabinet(): Assembly {
  const a = new Assembly();
  // Round 40: painted (bare steel read as a stray bright box on the right wall).
  a.box([0.5, 2.1, 1.3], [0, 1.05, 0], PANEL, 10);
  for (const z of [-0.325, 0.325]) a.box([0.012, 1.96, 0.61], [-0.256, 1.05, z], PANEL, 3);
  a.box([0.02, 1.9, 0.03], [-0.26, 1.05, 0], STEEL, 3);
  a.box([0.03, 0.14, 0.06], [-0.27, 1.6, 0.4], STEEL, 4);
  for (const y of [0.35, 0.45, 0.55]) a.box([0.02, 0.04, 0.9], [-0.26, y, 0], PANEL, 3);
  a.lathe([[0.05, 0], [0.07, 0], [0.07, 0.035], [0.058, 0.05], [0.058, 0.08], [0.05, 0.085]], STEEL, { segments: 10, at: [0, 2.1, 0.3] });
  // Round 44: the conduit runs on up the pilaster to the cable tray.
  a.rod([[0, 2.1, 0.3], [0, 8.4, 0.3]], 0.05, STEEL, { sides: 10 });
  a.rod([[0.05, 2.1, -0.35], [0.05, 8.4, -0.35]], 0.032, STEEL, { sides: 8 });
  return a;
}

/**
 * The control room front, origin at the foot of its centre: a dado wall under a projecting
 * sill, deep mullions with cover caps, a transom, and a panelled steel door in the last bay.
 */
function controlRoom(): Assembly {
  const a = new Assembly();
  const w = 10;
  const jambs = [3.68, 4.66];
  const inner = jambs[0] - 0.03;
  const outer = jambs[1] + 0.03;
  for (const [x0, x1] of [[-w / 2, inner], [outer, w / 2]] as const) {
    a.box([x1 - x0, 1.1, 0.4], [(x0 + x1) / 2, 0.55, 0], STEEL, 12);
    a.box([x1 - x0, 0.06, 0.5], [(x0 + x1) / 2, 1.13, 0.05], STEEL, 6);
  }
  a.box([w, 0.5, 0.4], [0, 3.45, 0], STEEL, 12);
  // Round 41: five wide lights with a transom near the head, as the concept booth: one glazed
  // room front through which the lit room and its consoles read (twelve narrow lights and a
  // mid-height rail read as a strip of separate blue panes).
  for (let k = 0; k <= 5; k++) {
    const x = -w / 2 + (k * w) / 5;
    const post = k === 0 || k === 5 ? 0.24 : 0.14;
    a.box([post, 2.04, 0.24], [x, 2.18, 0.04], STEEL, 4);
    a.box([post + 0.04, 2.04, 0.03], [x, 2.18, 0.175], STEEL, 3);
  }
  a.box([w, 0.08, 0.2], [0, 2.78, 0.05], STEEL, 4);
  for (const x of jambs) a.box([0.06, 2.1, 0.2], [x, 1.05, 0.05], STEEL, 4);
  // Door leaf: a slab with a pressed panel, hung on three hinges, lever handle on a rose.
  const leaf = model();
  leaf.box({ size: [0.9, 2.07, 0.045], center: [4.17, 1.045, 0.06], material: STEEL });
  leaf.inset(sel.facing('+z', 10).largest().one(), { thickness: 0.13, region: 'merged', label: 'panel' });
  leaf.extrude(sel.createdBy('panel', 'inner'), { distance: -0.012, region: 'merged', label: 'panel-depth' });
  leaf.bevel(sel.edges.dihedral('>', 80), { width: 0.004, segments: 1 });
  a.add(leaf);
  a.box([0.86, 0.22, 0.004], [4.17, 0.14, 0.0845], STEEL);
  for (const y of [0.25, 1.05, 1.85]) a.rod([[3.716, y - 0.05, 0.09], [3.716, y + 0.05, 0.09]], 0.011, STEEL, { sides: 8 });
  a.lathe([[0, 0], [0.03, 0], [0.03, 0.008], [0.024, 0.012], [0, 0.012]], STEEL, { segments: 10, dir: '+z', at: [4.55, 1.02, 0.0825] });
  a.rod([[4.55, 1.02, 0.09], [4.55, 1.02, 0.14], [4.43, 1.02, 0.14]], 0.009, STEEL, { sides: 6, bend: { radius: 0.02, segments: 3 } });
  return a;
}

/** Conduits and a junction box on the aisle face of a right-hand column (origin at its foot). */
/**
 * Services on a right-hand column. Three variants so the wall does not stamp: the conduit
 * bundle, the isolator and the risers on the entrance face change spacing, size and height.
 */
const COLUMN_RUNS = [
  { conduits: [-0.5, -0.32, -0.14], box: [0.22, 0.7, 0.5, 1.55], risers: [[0.45, 0.075], [0.75, 0.05]], isolator: [0.55, 0.75, 1.45, 1.7] },
  { conduits: [-0.62, -0.5, -0.2], box: [0.3, 1.1, 0.62, 1.9], risers: [[0.38, 0.11]], isolator: [0.4, 0.5, 1.2, 2.4] },
  { conduits: [-0.42, -0.3], box: [0.18, 0.45, 0.36, 1.25], risers: [[0.5, 0.05], [0.68, 0.05], [0.95, 0.085]], isolator: [0.7, 0.95, 1.6, 1.45] },
] as const;

function columnRun(v: number): Assembly {
  const o = COLUMN_RUNS[v % COLUMN_RUNS.length]!;
  const a = new Assembly();
  for (const z of o.conduits) a.rod([[-0.06, 0.3, z], [-0.06, HALL.height - 1.4, z]], 0.035, STEEL, { sides: 8 });
  const zc = (o.conduits[0] + o.conduits[o.conduits.length - 1]!) / 2;
  const span = Math.abs(o.conduits[o.conduits.length - 1]! - o.conduits[0]) + 0.14;
  for (const y of [1.2 + v * 0.3, 3.4, 5.6 - v * 0.2, 7.8]) a.box([0.05, 0.06, span], [-0.05, y, zc], STEEL, 4);
  const [bw, bh, bd, by] = o.box;
  // Round 40: painted electrical panels (bare steel read as a stray bright box on the right wall):
  // a door in a frame, a lever handle and a rating plate.
  a.box([bw, bh, bd], [-0.01 - bw / 2, by, 0.35], PANEL, 6);
  a.box([0.02, bh - 0.1, bd - 0.08], [-0.025 - bw, by, 0.35], PANEL, 3);
  a.box([0.03, 0.12, 0.03], [-0.05 - bw, by + 0.05, 0.35 + bd / 2 - 0.1], STEEL, 3);
  a.box([0.006, 0.08, 0.14], [-0.036 - bw, by + bh / 2 - 0.15, 0.35], STEEL, 1);
  a.lathe([[0.03, 0], [0.046, 0], [0.046, 0.03], [0.037, 0.04], [0.037, 0.06], [0.03, 0.065]], STEEL, { segments: 8, at: [-0.1, by + bh / 2, 0.35] });
  a.rod([[-0.1, by + bh / 2, 0.35], [-0.1, HALL.height - 1.4, 0.35]], 0.03, STEEL, { sides: 8 });
  // On the face toward the entrance: rusted risers on stand-off clips and an isolator box.
  for (const [x, r] of o.risers) {
    a.rod([[x, 0, 1.0 + r + 0.04], [x, HALL.height - 0.6, 1.0 + r + 0.04]], r, 'material/rust', { sides: 12 });
    for (const y of [1.4, 3.6, 5.8, 8.0]) a.box([r * 2 + 0.06, 0.05, 0.06], [x, y + v * 0.25, 1.03], STEEL, 4);
  }
  const [iw, ih, ix, iy] = o.isolator;
  a.box([iw, ih, 0.22], [ix, iy, 1.11], PANEL, 8);
  a.box([iw - 0.05, ih - 0.07, 0.02], [ix, iy, 1.23], PANEL, 3);
  a.rod([[ix, iy + ih / 2, 1.11], [ix, HALL.height - 0.6, 1.11]], 0.035, STEEL, { sides: 8 });
  return a;
}

/**
 * Services under the soffit along the whole hall: a ladder tray of two rails and rungs carrying
 * three cables, on drop-rod hangers every five metres.
 */
function ceilingServices(): Assembly {
  const a = new Assembly();
  const y = HALL.height - 1.9;
  const len = HALL.length - 1;
  const soffit = HALL.height - 0.9;
  const first = -len / 2 + 2.5;
  const stations = 12;
  const every = { count: stations, offset: [0, 0, 5] as V3 };

  // Round 42: no pipe run with conduits and trapeze hangers along the centre: from the shot it drew
  // one long diagonal across the upper centre; the concept ceiling is bare coffered beams. The
  // cable tray over the aisle's right side stays.

  // Ladder tray: two rails, a rung every half metre, three cables that wander a little.
  for (const x of [4.955, 5.445]) a.box([0.02, 0.1, len], [x, y + 0.24, 0], GRATE, 3);
  a.add(crossBar(0.47, 0.03, 0.015, 0.004, GRATE, false), [5.2, y + 0.195, -len / 2 + 0.25], { count: Math.floor(len / 0.5), offset: [0, 0, 0.5] });
  for (const [i, c] of [{ x: 5.08, r: 0.022 }, { x: 5.2, r: 0.016 }, { x: 5.31, r: 0.02 }].entries()) {
    const points: [number, number, number][] = [];
    for (let k = 0; k <= 20; k++) {
      const z = -len / 2 + (len * k) / 20;
      const ends = k === 0 || k === 20;
      points.push([c.x + (ends ? 0 : Math.sin(k * 1.7 + i * 2.1) * 0.022), y + 0.21 + c.r, z]);
    }
    a.m.sweep({ profile: circle(c.r, 6), path: path.catmullRom(points, 2), sharpAngle: 70, material: GRATE });
  }
  const trayHanger = new Assembly();
  trayHanger.box([0.62, 0.04, 0.04], [5.2, y + 0.17, 0], STEEL, 3);
  for (const x of [4.91, 5.49]) trayHanger.rod([[x, y + 0.16, 0], [x, soffit, 0]], 0.01, STEEL, { sides: 6, caps: false });
  a.add(trayHanger, [0, 0, first], every);
  return a;
}

/** Inside the control booth: side walls, a roof slab, desks, and monitors that face the hall. */
function controlInterior(): Assembly {
  const a = new Assembly();
  const w = 10;
  const depth = 2.6;
  for (const x of [-w / 2, w / 2]) a.box([0.3, 3.7, depth], [x, 1.85, -depth / 2], CONCRETE_FLAT, 15);
  a.box([w + 0.3, 0.3, depth + 0.3], [0, 3.85, -depth / 2], CONCRETE_FLAT, 15);
  // One central console bank: a sloped desk and a riser of many small screens, a few amber,
  // so from the far end of the hall it reads as instruments, not one glowing strip.
  const bank = 5.6;
  // Round 41: the desk stands above the sill so the consoles read in the lower third of the
  // glazing, the lit room above them (the old tall riser filled the glazing with a dark band).
  a.box([bank, 1.3, 0.75], [0, 0.65, -1.0], STEEL, 10);
  const slope = new Assembly().box([bank, 0.06, 0.5], [0, 0, 0], STEEL, 4).close();
  slope.rotate(sel.all(), 'x', 18);
  a.add(slope, [0, 1.36, -0.9]);
  // Bright lamp-lit keys along the desk's front edge.
  for (let j = 0; j < 14; j++) a.box([0.22, 0.025, 0.06], [-bank / 2 + 0.3 + j * 0.39, 1.34, -0.72], j % 5 === 2 ? AMBER : SCREEN, 3);
  // Monitors stand on the desk in one row, a few on a low riser behind: each a screen in a bezel.
  a.box([bank, 0.42, 0.18], [0, 1.55, -1.3], STEEL, 8);
  for (let j = 0; j < 8; j++) {
    const x = -bank / 2 + 0.45 + j * 0.67;
    const wide = j % 3 === 1 ? 0.54 : 0.42;
    a.box([wide + 0.08, 0.36, 0.05], [x, 1.62, -1.12], STEEL, 2);
    a.box([wide, 0.28, 0.02], [x, 1.62, -1.09], j % 4 === 2 ? AMBER : SCREEN, 2);
    if (j % 2 === 0) {
      a.box([0.46, 0.32, 0.05], [x + 0.3, 1.98, -1.32], STEEL, 2);
      a.box([0.38, 0.24, 0.02], [x + 0.3, 1.98, -1.29], j === 4 ? AMBER : SCREEN, 2);
    }
  }
  // The back wall carries a mimic board: dark panels with rows of small lit indicators, so the
  // room behind the consoles reads as a room, not a flat glow.
  for (let k = 0; k < 4; k++) {
    const x = -1.95 + k * 1.3;
    a.box([1.1, 0.9, 0.06], [x, 2.55, -2.5], STEEL, 2);
    for (let i = 0; i < 3; i++) for (let j = 0; j < 5; j++) {
      if ((i * 5 + j + k) % 3 === 0) continue;
      a.box([0.12, 0.05, 0.02], [x - 0.4 + j * 0.2, 2.3 + i * 0.25, -2.46], (i + j + k) % 4 === 0 ? AMBER : SCREEN, 2);
    }
  }
  // Instrument cabinets either side: dark fronts with rows of small indicator lamps.
  for (const x of [-4.0, -3.0, 3.0, 4.0]) {
    a.box([0.9, 2.3, 0.5], [x, 1.15, -1.9], STEEL, 8);
    for (let i = 0; i < 4; i++) for (let j = 0; j < 3; j++) {
      const lamp = (i * 3 + j + Math.round(x)) % 4;
      if (lamp === 0) continue;
      a.box([0.09, 0.06, 0.02], [x - 0.25 + j * 0.25, 1.3 + i * 0.22, -1.64], lamp === 2 ? AMBER : SCREEN, 2);
    }
  }
  // The room is lit: a pale teal back wall behind the cabinets and two fluorescent strips
  // under the ceiling, so through the glazing it reads as a room, not a glow.
  a.box([w - 0.3, 3.7, 0.1], [0, 1.85, -2.6], 'material/booth-wall', 5);
  for (const x of [-2.6, 2.6]) {
    // Round 41: hung lower (3.62 -> 3.05) so the tubes show through the glazing under the head.
    a.box([3.2, 0.06, 0.16], [x, 3.09, -1.1], STEEL, 3);
    a.box([3.0, 0.03, 0.1], [x, 3.05, -1.1], 'material/booth-lamp', 2);
  }
  return a;
}

// ---- structure ------------------------------------------------------------------------------

/**
 * The left wall as one casting with a real opening above the gallery in each bay (5.6 m
 * wide, 3.4 m high, centred 8.6 m up). Only the openings' arrises are free: the wall's own
 * edges meet the floor, the soffit and the end walls.
 */
function windowWall(): Assembly {
  const { wall, height, length, centreZ } = HALL;
  const { low, high } = WINDOW;
  const w = WINDOW.width / 2;
  const holes: P2[][] = [];
  // Layout's window openings, in hall-local Z.
  for (let i = 0; i < WINDOWS; i++)
    for (const z of windowOpenings(i)) {
      const c = z - centreZ;
      holes.push([[c - w, low], [c + w, low], [c + w, high], [c - w, high]]);
    }
  const outline: P2[] = [[-length / 2, 0], [length / 2, 0], [length / 2, height], [-length / 2, height]];
  const reveals: Arrises = { key: 'reveal', edges: () => sel.createdBy('wall', 'hole').toEdges('touching') };
  const place = (p: Model) => {
    p.rotate(sel.all(), 'y', 90);
    p.translate(sel.all(), [-wall / 2, 0, 0]);
  };
  return new Assembly().prism(outline, wall, CONCRETE, 20, place, { holes, only: reveals, label: 'wall' });
}

/**
 * The floor drain: a frame of two angles, bearing bars that run with the hall and cross
 * rods under them every half metre. Bars along the view do not beat against the pixel grid
 * the way the old 9 cm cross bars did.
 */
function drain(): Assembly {
  const len = HALL.length - 2;
  // The bars are chamfered before the rods exist: a bevel tests its faces against every other.
  const bars = new Assembly();
  for (const x of [-0.24, 0.24]) bars.box([0.05, 0.024, len], [x, 0.012, 0], GRATE, 3);
  for (let i = 0; i < 9; i++) bars.box([0.016, 0.02, len - 0.06], [-0.2 + i * 0.05, 0.01, 0], GRATE, 1.5);
  for (const z of [-len / 2 + 0.015, len / 2 - 0.015]) bars.box([0.43, 0.024, 0.03], [0, 0.012, z], GRATE, 3);
  const a = new Assembly().add(bars);
  a.add(crossBar(0.43, 0.012, 0.01, 0.003, GRATE, true), [0, 0.004, -len / 2 + 0.5], { count: Math.round(len / 0.5) - 1, offset: [0, 0, 0.5] });
  return a;
}

/** A plain structural block: `only` names the arrises that are free. */
function block(size: V3, slot: string, mm = 0, only?: Arrises): Assembly {
  return new Assembly().box(size, [0, 0, 0], slot, mm, only);
}

/**
 * A thin emissive pane whose two large faces carry a picture across 0..1. The unit pane is
 * projected first; scaling the geometry afterwards leaves the corner UVs where they are.
 */
function pane(size: V3, normal: 'x' | 'z', slot: string): Model {
  const m = model();
  m.box({ size: [1, 1, 1], center: normal === 'x' ? [0, 0.5, -0.5] : [0.5, 0.5, 0], material: slot });
  m.uv.project({ mode: 'box', scale: 1 });
  m.uv.project({ mode: 'planar', axis: normal, scale: 1, faces: sel.facing(`+${normal}`, 10).or(sel.facing(`-${normal}`, 10)) });
  m.translate(sel.all(), normal === 'x' ? [0, -0.5, 0.5] : [-0.5, -0.5, 0]);
  m.scale(sel.all(), t3(size));
  m.markSharp(sel.edges.all());
  return m;
}

function floor(): Assembly {
  const { width, wall, length } = HALL;
  const a = new Assembly();
  // The strips butt flush: a floor has no arris between its dry and wet stone.
  // Machine side: water off the casings stands in larger pools that mirror the pumps.
  a.box([WET_STRIP.min + width / 2, wall, length], [(-width / 2 + WET_STRIP.min) / 2, 0, 0], 'material/floor-left');
  a.box([width / 2 - WET_STRIP.max, wall, length], [(width / 2 + WET_STRIP.max) / 2, 0, 0], 'material/floor');
  a.box([WET_STRIP.max - WET_STRIP.min, wall, length], [(WET_STRIP.min + WET_STRIP.max) / 2, 0, 0], 'material/floor-wet');
  return a;
}

/** Ceiling slab with a coffer grid under it: main beams on the column lines, ribs between. */
function ceiling(): Assembly {
  const { width, wall, length } = HALL;
  const a = new Assembly();
  a.box([width, wall, length], [0, 0, 0], CONCRETE_FLAT);
  for (const x of [PIER_LINE_X, HALL.columnRight, (PIER_LINE_X + HALL.columnRight) / 2]) a.box([0.8, 0.8, length], [x, -wall / 2 - 0.4, 0], CONCRETE_FLAT, 20, UNDER_ALONG_Z);
  for (let z = -length / 2 + BAY / 2; z < length / 2; z += BAY) a.box([width, 0.6, 0.6], [0, -wall / 2 - 0.3, z], CONCRETE_FLAT, 20, UNDER_ALONG_X);
  return a;
}

/**
 * The lamp girder, origin on the hall's centre line at its underside: a riveted plate girder
 * under the cross beams that carries the pendants' drop rods, with a stiffener every 1.5 m.
 * It and the cross beams are what the lamps' up-spill catches overhead.
 */
function girder(): Assembly {
  const len = HALL.length - 1.2;
  const depth = 0.5;
  // Painted over in the hall grey and dusted matt: bare steel read as a white streak over
  // the lamps, red oxide as an orange one.
  const PAINT = CONCRETE_FLAT;
  const a = new Assembly();
  a.box([0.36, 0.035, len], [0, 0.0175, 0], PAINT, 4);
  a.box([0.36, 0.035, len], [0, depth - 0.0175, 0], PAINT, 4);
  a.box([0.022, depth - 0.07, len], [0, depth / 2, 0], PAINT, 2);
  const stiffener = new Assembly();
  for (const x of [-0.095, 0.095]) stiffener.box([0.15, depth - 0.07, 0.016], [x, depth / 2, 0], PAINT, 2);
  a.add(stiffener, [0, 0, -len / 2 + 0.75], { count: Math.floor(len / 1.5), offset: [0, 0, 1.5] });
  return a;
}

interface Entry {
  readonly key: string;
  readonly build: () => Assembly | Model;
  /** Material of a mesh whose single slot is named `surface`. */
  readonly surface?: string;
}

const ENTRIES: readonly Entry[] = [
  { key: 'pendant', build: pendant },
  { key: 'wall-run', build: wallRun },
  { key: 'console-room', build: controlRoom },
  { key: 'console-interior', build: controlInterior },
  { key: 'drain', build: drain },
  { key: 'girder', build: girder },
  { key: 'window-wall', build: windowWall },
  // Round 44: the spillway matte behind the openings (see vista.ts), a unit pane scaled by the scene.
  { key: 'vista-card', build: () => pane([1, 1, 0.02], 'z', 'surface'), surface: 'material/vista' },
  ...COLUMN_RUNS.map((_, v) => ({ key: `column-run-${v}`, build: () => columnRun(v) })),
  { key: 'ceiling-services', build: ceilingServices },
  { key: 'drain-pit', build: () => block([0.46, 0.006, HALL.length - 2], 'surface'), surface: 'material/drain-pit' },
  { key: 'console-glass', build: () => pane([9.8, 2.1, 0.04], 'z', 'surface'), surface: 'material/console' },
  { key: 'gallery', build: gallery },
  { key: 'ladder', build: ladder },
  { key: 'gallery-window', build: galleryWindow },
  { key: 'services', build: services },
  { key: 'cabinet', build: cabinet },
  { key: 'pier', build: () => block([PIER.wallSize, HALL.height, PIER.wallSize], 'surface', 25, VERTICAL), surface: CONCRETE },
  { key: 'floor', build: floor },
  // The footing course under a 1.5x pump plinth (7.96 x 8.57 m): 0.3 m wider all round, 0.24 m high.
  { key: 'plinth-step', build: () => new Assembly().box([8.56, 0.24, 9.17], [0, 0.12, 0], 'surface', 25), surface: 'material/footing' },
  { key: 'ceiling', build: ceiling },
  // Walls meet the floor, the soffit and each other on every edge: nothing is free to chamfer.
  { key: 'side-wall', build: () => block([HALL.wall, HALL.height, HALL.length], 'surface'), surface: CONCRETE },
  { key: 'end-wall', build: () => block([HALL.width, HALL.height, HALL.wall], 'surface'), surface: CONCRETE },
  { key: 'column', build: () => block([HALL.columnSize, HALL.height, HALL.columnSize], 'surface', 25, VERTICAL), surface: CONCRETE },
  { key: 'beam', build: () => block([HALL.width, 1.2, 1.3], 'surface', 20, UNDER_ALONG_X), surface: CONCRETE_FLAT },
];

/** Every hall mesh as `mesh/<key>`, its slots bound to the hall's materials. */
export function hallMeshes(guid: (key: string) => AssetGuidValue, only?: readonly string[]): Result<Record<string, MeshAsset>, ModelingError> {
  warnings.length = 0;
  const out: Record<string, MeshAsset> = {};
  for (const entry of ENTRIES) {
    if (only !== undefined && !only.includes(entry.key)) continue;
    const built = entry.build();
    const m = built instanceof Assembly ? built.close() : built;
    if (built instanceof Assembly) m.uv.project({ mode: 'box', scale: 1 });
    const finished = m.finish({ key: entry.key, normals: NORMALS });
    if (!finished.ok) return finished;
    const mesh = finished.value[`mesh/${entry.key}`] as MeshAsset;
    out[`mesh/${entry.key}`] = {
      ...mesh,
      materialSlots: (mesh.materialSlots ?? []).map((slot) => {
        const material = entry.surface ?? slot.slotName;
        return { slotName: slot.slotName, sourceKey: `vault:${material}`, defaultMaterial: guid(material) };
      }),
    };
  }
  return ok(out);
}

/** Mesh keys in build order, for tools that build one mesh at a time. */
export const HALL_MESH_KEYS: readonly string[] = ENTRIES.map((entry) => entry.key);
