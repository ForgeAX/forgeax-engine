// The made objects of shot 1 as modelling sessions: the fence and the station building.
// Positions come from approach-layout.ts; the fence is in the terrain-following frame of
// approach-parts.ts (`APPROACH_ORIGIN`), the station in its own frame (X along the track,
// +Z toward it, origin at the middle of its footprint at floor level).
//
// Every material here is triplanar in object space or untextured, so charts are plain box
// projections in metres.
import { type Model, type ModelingError, model, sel } from '@forgeax/engine/modeling';
import type { MeshAsset } from '@forgeax/engine/types';
import { ok, type Result } from '@forgeax/engine/types';
import { STATION } from './approach-layout.ts';
import { APPROACH_ORIGIN, FENCE_POSTS, type FencePost } from './approach-parts.ts';
import { hash2 } from './noise.ts';

type P2 = readonly [number, number];
type V3 = readonly [number, number, number];
const t3 = (v: V3): [number, number, number] => [v[0], v[1], v[2]];
const DEG = Math.PI / 180;
/** Large faces stay flat; chamfers carry the turn between them. */
const NORMALS = { mode: 'weighted', bevelBorrow: 60 } as const;

function circle(radius: number, sides: number): P2[] {
  const out: P2[] = [];
  for (let i = 0; i < sides; i++) out.push([Math.cos((i / sides) * Math.PI * 2) * radius, Math.sin((i / sides) * Math.PI * 2) * radius]);
  return out;
}

/** Hard normals only where the surface really breaks. */
function settle(m: Model, angle = 62): Model {
  const hard = sel.edges.dihedral('>', angle);
  if (m.count(hard) > 0) m.markSharp(hard);
  return m;
}

/** A block with its arrises chamfered `bevel` wide (0 leaves them sharp). */
export function block(size: V3, center: V3, slot: string, bevel = 0): Model {
  const m = model();
  m.box({ size: t3(size), center: t3(center), material: slot });
  if (bevel > 0) m.bevel(sel.edges.dihedral('>', 80), { width: bevel, segments: 1 });
  return settle(m);
}

/** A round bar through `points`, capped. */
export function rod(points: readonly V3[], radius: number, slot: string, sides = 8): Model {
  const m = model();
  const a = points[0] as V3;
  const b = points[1] as V3;
  const upright = Math.abs(b[1] - a[1]) > 0.9 * Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
  m.sweep({
    profile: circle(radius, sides),
    path: points.map(t3),
    caps: true,
    sharpAngle: 70,
    material: slot,
    ...(upright ? { up: [1, 0, 0] as [number, number, number] } : {}),
  });
  return m;
}

/** An XY outline with holes, `depth` thick from z = 0, every arris chamfered. */
export function plate(outline: readonly P2[], holes: readonly (readonly P2[])[], depth: number, slot: string, bevel: number): Model {
  const m = model();
  m.extrudePolygon({ points: outline, depth, material: slot, ...(holes.length > 0 ? { holes } : {}) });
  if (bevel > 0) {
    m.markSharp(sel.edges.all(), false);
    m.bevel(sel.edges.dihedral('>', 80), { width: bevel, segments: 1 });
  }
  return settle(m);
}

export const rect = (x0: number, y0: number, x1: number, y1: number): P2[] => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];

export type Slot = NonNullable<MeshAsset['materialSlots']>[number];
export function finish(m: Model, key: string, material: (slot: string) => Slot): Result<MeshAsset, ModelingError> {
  m.uv.project({ mode: 'box', scale: 1 });
  const finished = m.finish({ key, normals: NORMALS });
  if (!finished.ok) return finished;
  const mesh = finished.value[`mesh/${key}`] as MeshAsset;
  return ok({ ...mesh, materialSlots: (mesh.materialSlots ?? []).map((slot) => material(slot.slotName)) });
}

// ---- fence -------------------------------------------------------------------------------

const POST = 'post';
const RAIL = 'rail';
const MOSS = 'moss';
/** Half width of a post. */
const POST_HALF = 0.095;

/** A squared timber post standing on y = 0 and running 0.4 m into the ground: chamfered arrises, weathered cap. */
function fencePost(height: number, seed: number): Model {
  const r = POST_HALF * Math.SQRT2;
  const m = model();
  m.revolve({ points: [[0, -0.4], [r, -0.4], [r, height - 0.012], [r * 0.82, height + 0.02], [0, height + 0.045]], segments: 4, material: POST });
  m.rotate(sel.all(), 'y', 45);
  m.markSharp(sel.edges.all(), false);
  m.bevel(sel.edges.dihedral('>', 80), { width: 0.014, segments: 1 });
  settle(m, 40);
  // A cushion of moss on most caps.
  if (hash2(seed, 6, 4401) > 0.25) {
    const cap = model();
    cap.sphere({ radius: 0.1, widthSegments: 10, heightSegments: 6, material: MOSS });
    cap.scale(sel.all(), [1 + 0.25 * hash2(seed, 7, 4401), 0.42, 1 + 0.25 * hash2(seed, 8, 4401)]);
    cap.translate(sel.all(), [(hash2(seed, 9, 4401) - 0.5) * 0.03, height + 0.012, (hash2(seed, 10, 4401) - 0.5) * 0.03]);
    m.append(cap);
  }
  return m;
}

/** The fence: old timber posts and two rusted pipe rails that sag, with gaps where a rail has gone. */
export function fenceMesh(material: (slot: string) => NonNullable<MeshAsset['materialSlots']>[number]): Result<MeshAsset, ModelingError> {
  const m = model();
  const rel = (p: V3): V3 => [p[0] - APPROACH_ORIGIN[0], p[1], p[2] - APPROACH_ORIGIN[2]];
  const along = (p: FencePost, t: number): V3 => [p.base[0] + p.axis[0] * t, p.base[1] + p.axis[1] * t, p.base[2] + p.axis[2] * t];
  FENCE_POSTS.forEach((p, k) => {
    const post = fencePost(p.height, k);
    post.rotate(sel.all(), 'y', hash2(k, 5, 4401) * 30);
    // Lean: the axis is nearly +Y; tilt about Z for its X part and about X for its Z part.
    post.rotate(sel.all(), 'z', -Math.asin(p.axis[0]) / DEG);
    post.rotate(sel.all(), 'x', Math.asin(p.axis[2]) / DEG);
    post.translate(sel.all(), t3(rel(p.base)));
    m.append(post);
    const q = FENCE_POSTS[k + 1];
    if (q === undefined) return;
    for (const [frac, radius, row] of [[0.84, 0.024, 0], [0.42, 0.022, 1]] as const) {
      const gone = hash2(k, 10 + row, 4403);
      if (gone > 0.88) continue;
      const a = along(p, p.height * frac);
      let c = along(q, q.height * frac);
      // Some rails have dropped at one end and hang to the ground.
      if (gone > 0.78) c = [q.base[0] - (q.base[0] - p.base[0]) * 0.22, q.base[1] + 0.05, q.base[2] - (q.base[2] - p.base[2]) * 0.22 + 0.15];
      const pts: V3[] = [];
      const steps = 5;
      for (let i = 0; i <= steps; i++) {
        const t = i / steps;
        const sag = 0.04 * Math.sin(Math.PI * t) * (0.6 + hash2(k, 20 + row, 4403));
        pts.push(rel([a[0] + (c[0] - a[0]) * t, a[1] + (c[1] - a[1]) * t - sag, a[2] + (c[2] - a[2]) * t]));
      }
      m.append(rod(pts, radius, RAIL, 8));
    }
  });
  return finish(m, 'fence', material);
}

// ---- station -----------------------------------------------------------------------------

const CONCRETE = 'concrete';
const STEEL = 'steel';
const DOOR = 'door';
const GLASS = 'glass';
const DARK = 'dark';
const ROOF_RAIL = 'roof-rail';

const ST = STATION;
const HL = ST.length / 2;
const HD = ST.depth / 2;
const H = ST.height;
/** Wall thickness and how far the walls run into the ground. */
const WALL = 0.36;
const FOOT = -1.2;
/** Three window bays on the front and the door in the near end, in the station's frame. */
// Round 38: a long band of four bays (was three 2.3 m bays from x -2.4): the concept's ruin
// shows one wide run of broken industrial glazing along the side.
export const STATION_WINDOWS = Object.freeze({ x0: -5.6, width: 2.6, pier: 0.25, count: 4, y0: 0.95, y1: 3.3, pane: 0.43 });
export const STATION_DOOR = Object.freeze({ z0: 0.4, z1: 1.6, y1: 2.3 });

/** A steel-framed window of small panes, most of them broken, centred on x in [x0, x1] at depth z. */
function windowFrame(out: Model, x0: number, x1: number, z: number, seed: number): void {
  const W = STATION_WINDOWS;
  const nx = Math.round((x1 - x0) / W.pane);
  const ny = Math.round((W.y1 - W.y0) / W.pane);
  const px = (x1 - x0) / nx;
  const py = (W.y1 - W.y0) / ny;
  const bars = model();
  for (let i = 0; i <= nx; i++) {
    const heavy = i === 0 || i === nx;
    bars.box({ size: [heavy ? 0.07 : 0.032, W.y1 - W.y0, heavy ? 0.08 : 0.05], center: [x0 + i * px, (W.y0 + W.y1) / 2, z], material: STEEL });
  }
  for (let j = 0; j <= ny; j++) {
    const heavy = j === 0 || j === ny;
    bars.box({ size: [x1 - x0, heavy ? 0.07 : 0.032, heavy ? 0.08 : 0.05], center: [(x0 + x1) / 2, W.y0 + j * py, z - 0.002], material: STEEL });
  }
  out.append(settle(bars));
  for (let i = 0; i < nx; i++)
    for (let j = 0; j < ny; j++) {
      const r = hash2(i, j, seed);
      if (r < 0.45) continue;
      const a0 = x0 + i * px + 0.018;
      const a1 = a0 + px - 0.036;
      const b0 = W.y0 + j * py + 0.018;
      const b1 = b0 + py - 0.036;
      const pane = model();
      // Whole panes, and shards left in the corners of broken ones.
      const outline: P2[] =
        r > 0.66
          ? rect(a0, b0, a1, b1)
          : [[a0, b0], [a1, b0], [a1, b0 + (b1 - b0) * (0.25 + 0.4 * hash2(i, j, seed + 3))], [a0 + (a1 - a0) * (0.3 + 0.5 * hash2(i, j, seed + 2)), b0 + (b1 - b0) * (0.5 + 0.4 * hash2(i, j, seed + 4))], [a0, b0 + (b1 - b0) * 0.3]];
      pane.extrudePolygon({ points: outline, depth: 0.006, material: GLASS });
      pane.translate(sel.all(), [0, 0, z - 0.003]);
      out.append(pane);
    }
}

/** The station building: walls with real reveals, slabs, steel windows, a rusted door, roof rail. */
export function stationMesh(material: (slot: string) => NonNullable<MeshAsset['materialSlots']>[number]): Result<MeshAsset, ModelingError> {
  const m = model();
  const W = STATION_WINDOWS;
  const D = STATION_DOOR;
  const bays: [number, number][] = [];
  for (let i = 0; i < W.count; i++) bays.push([W.x0 + i * (W.width + W.pier), W.x0 + i * (W.width + W.pier) + W.width]);

  // Front wall (faces the track, +Z) with the window openings; back wall plain.
  const front = plate(rect(-HL, FOOT, HL, H), bays.map(([a, b]) => rect(a, W.y0, b, W.y1)), WALL, CONCRETE, 0.03);
  front.translate(sel.all(), [0, 0, HD - WALL]);
  m.append(front);
  const back = plate(rect(-HL, FOOT, HL, H), [], WALL, CONCRETE, 0.03);
  back.translate(sel.all(), [0, 0, -HD]);
  m.append(back);
  // End walls fit between them. A rotation of +90 degrees about Y sends outline X to -Z and
  // the plate's depth to +X.
  const near = plate(rect(-HD + WALL, FOOT, HD - WALL, H), [rect(-D.z1, 0.02, -D.z0, D.y1)], WALL, CONCRETE, 0.03);
  near.rotate(sel.all(), 'y', 90);
  near.translate(sel.all(), [-HL, 0, 0]);
  m.append(near);
  const far = plate(rect(-HD + WALL, FOOT, HD - WALL, H), [], WALL, CONCRETE, 0.03);
  far.rotate(sel.all(), 'y', 90);
  far.translate(sel.all(), [HL - WALL, 0, 0]);
  m.append(far);
  // The unlit inside, seen through every opening. Round 41: set 1.4 m back from the front
  // wall (was 0.15 m behind it): the broken panes now show a dark room with depth, its floor
  // and the wall's inner reveals, not a black panel pressed against the glass.
  const roomDepth = ST.depth - 2 * WALL - 1.55;
  m.append(block([ST.length - 2 * WALL - 0.3, H - 0.2, roomDepth], [0, H / 2 - 0.05, -HD + WALL + 0.15 + roomDepth / 2], DARK));

  // Plinth course, string course over the windows, roof slab that oversails, parapet upstand.
  m.append(block([ST.length + 0.2, 0.62, ST.depth + 0.2], [0, -0.29, 0], CONCRETE, 0.035));
  m.append(block([ST.length + 0.18, 0.24, ST.depth + 0.18], [0, 3.62, 0], CONCRETE, 0.03));
  m.append(block([ST.length + 0.7, 0.3, ST.depth + 0.7], [0, H + 0.15, 0], CONCRETE, 0.04));
  for (const [sx, sz, cx, cz] of [[ST.length + 0.3, 0.22, 0, HD + 0.04], [ST.length + 0.3, 0.22, 0, -HD - 0.04], [0.22, ST.depth + 0.3, HL + 0.04, 0], [0.22, ST.depth + 0.3, -HL - 0.04, 0]] as const)
    m.append(block([sx, 0.34, sz], [cx, H + 0.3 + 0.17, cz], CONCRETE, 0.03));
  // Lift-motor room and a vent on the roof.
  m.append(block([2.8, 1.5, 2.4], [2.4, H + 0.3 + 0.75, -1.1], CONCRETE, 0.04));
  m.append(block([3.1, 0.16, 2.7], [2.4, H + 0.3 + 1.58, -1.1], CONCRETE, 0.03));
  m.append(rod([[-3.4, H + 0.3, -1.6], [-3.4, H + 1.25, -1.6]], 0.16, STEEL, 12));
  m.append(block([0.5, 0.06, 0.5], [-3.4, H + 1.3, -1.6], STEEL, 0.012));

  // Window sills, steel frames and what is left of the glass.
  bays.forEach(([a, b], i) => {
    m.append(block([b - a + 0.24, 0.1, 0.5], [(a + b) / 2, W.y0 - 0.05, HD - 0.19], CONCRETE, 0.02));
    windowFrame(m, a, b, HD - 0.2, 5201 + i * 17);
  });

  // Door in the near end: a steel frame, a rusted leaf standing ajar, a canopy on brackets, a step.
  const dzm = (D.z0 + D.z1) / 2;
  const dw = D.z1 - D.z0;
  for (const z of [D.z0 + 0.03, D.z1 - 0.03]) m.append(block([0.1, D.y1, 0.07], [-HL + 0.14, D.y1 / 2, z], STEEL, 0.008));
  m.append(block([0.1, 0.07, dw], [-HL + 0.14, D.y1 - 0.035, dzm], STEEL, 0.008));
  const leaf = model();
  leaf.box({ size: [0.045, D.y1 - 0.1, dw - 0.1], center: [0, (D.y1 - 0.1) / 2, (dw - 0.1) / 2], material: DOOR });
  leaf.bevel(sel.edges.dihedral('>', 80), { width: 0.006, segments: 1 });
  // Pressed panels: two recesses on the outer face.
  for (const [y0, y1] of [[0.18, 1.0], [1.14, 2.06]] as const) leaf.append(block([0.012, y1 - y0, dw - 0.34], [-0.027, (y0 + y1) / 2, (dw - 0.1) / 2], DOOR, 0.004));
  leaf.append(rod([[-0.07, 1.05, dw - 0.24], [-0.07, 1.05, dw - 0.36]], 0.012, STEEL, 6));
  settle(leaf);
  // Round 38: ajar 38 degrees (was 16): the dark hall behind shows, so it reads as a doorway.
  leaf.rotate(sel.all(), 'y', 38);
  leaf.translate(sel.all(), [-HL + 0.16, 0.04, D.z0 + 0.05]);
  m.append(leaf);
  // Round 38: a cast surround proud of the end wall, jambs and a lintel, so the door is recessed.
  for (const z of [D.z0 - 0.15, D.z1 + 0.15]) m.append(block([0.3, D.y1 + 0.3, 0.3], [-HL - 0.15, (D.y1 + 0.3) / 2, z], CONCRETE, 0.025));
  m.append(block([0.34, 0.3, dw + 0.6], [-HL - 0.17, D.y1 + 0.15, dzm], CONCRETE, 0.025));
  m.append(block([1.0, 0.13, dw + 0.9], [-HL - 0.5, D.y1 + 0.42, dzm], CONCRETE, 0.025));
  for (const z of [D.z0 - 0.2, D.z1 + 0.2]) {
    const bracket = plate([[0, 0], [0.8, 0.42], [0.8, 0.5], [0, 0.5]], [], 0.1, CONCRETE, 0.012);
    bracket.translate(sel.all(), [-HL - 0.8, D.y1 - 0.15, z - 0.05]);
    // Built pointing along +X from the wall; the canopy stands off toward -X.
    bracket.rotate(sel.all(), 'y', 180, [-HL - 0.4, 0, z]);
    m.append(bracket);
  }
  m.append(block([0.7, 0.16, dw + 0.5], [-HL - 0.35, 0.0, dzm], CONCRETE, 0.02));

  // Services on the walls: downpipe with brackets, a conduit to a junction box, a lamp arm.
  m.append(rod([[-HL + 0.9, 0, HD + 0.09], [-HL + 0.9, H + 0.1, HD + 0.09]], 0.055, STEEL, 10));
  for (const y of [0.6, 2.4, 4.4, 6.0]) m.append(block([0.2, 0.05, 0.1], [-HL + 0.9, y, HD + 0.05], STEEL, 0.006));
  m.append(rod([[-3.3, 3.75, HD + 0.035], [-3.3, H - 0.4, HD + 0.035]], 0.02, STEEL, 6));
  m.append(block([0.26, 0.34, 0.12], [-3.3, H - 0.45, HD + 0.06], STEEL, 0.012));
  m.append(rod([[-HL - 0.02, 4.3, -1.6], [-HL - 0.55, 4.5, -1.6]], 0.025, STEEL, 6));
  m.append(block([0.3, 0.1, 0.2], [-HL - 0.62, 4.46, -1.6], STEEL, 0.012));

  // Roof rail: stanchions on base plates and two rails round the edge; a length is missing.
  const ry = H + 0.3;
  const ex = HL + 0.22;
  const ez = HD + 0.22;
  const corners: readonly P2[] = [[-ex, -ez], [ex, -ez], [ex, ez], [-ex, ez]];
  const loop: V3[] = [];
  for (let c = 0; c < 4; c++) {
    const a = corners[c] as P2;
    const b = corners[(c + 1) % 4] as P2;
    const n = Math.round(Math.hypot(b[0] - a[0], b[1] - a[1]) / 1.5);
    for (let i = 0; i < n; i++) loop.push([a[0] + ((b[0] - a[0]) * i) / n, ry, a[1] + ((b[1] - a[1]) * i) / n]);
  }
  loop.forEach((p, i) => {
    const q = loop[(i + 1) % loop.length] as V3;
    const lean = (hash2(i, 1, 5301) - 0.5) * 0.05;
    m.append(rod([p, [p[0] + lean, ry + 1.05, p[2] + lean]], 0.024, ROOF_RAIL, 6));
    m.append(block([0.12, 0.02, 0.12], [p[0], ry + 0.01, p[2]], ROOF_RAIL));
    for (const [h, r, row] of [[1.03, 0.022, 0], [0.54, 0.018, 1]] as const) {
      if (hash2(i, 2 + row, 5303) > 0.9) continue;
      const la = (hash2(i, 1, 5301) - 0.5) * 0.05 * (h / 1.05);
      const lb = (hash2((i + 1) % loop.length, 1, 5301) - 0.5) * 0.05 * (h / 1.05);
      m.append(rod([[p[0] + la, ry + h, p[2] + la], [q[0] + lb, ry + h, q[2] + lb]], r, ROOF_RAIL, 6));
    }
  });
  return finish(m, 'station', material);
}
