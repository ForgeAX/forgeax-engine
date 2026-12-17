// The portal door of shot 2 as modelling sessions: a thick riveted leaf with a framed
// window, three heavy hinges and a lever handle, and the deep steel frame lining the
// recessed reveal. Wear is composed from bakes of the geometry (layered enamel over rust
// that blooms from the bottom edge, runs below the rivets), published by a cooked job.
//
// Site coordinates as threshold-parts.ts: the leaf has its origin on the hinge line at
// floor level, closed along +Z with its outer face toward -X; the frame is in the site
// frame (origin on the walkway at the wall face under the middle of the door).
import { type AssetsJob, composeSurface, type Model, model, sel, type SurfaceSession, type SurfaceTextures } from '@forgeax/engine/modeling';
import { moduleDigest } from '@forgeax/engine/modeling/tools';
import { AssetGuid } from '@forgeax/engine/pack/source';
import { Materials } from '@forgeax/engine/render';
import type { Asset, AssetGuid as AssetGuidValue, MeshAsset } from '@forgeax/engine/types';
import { ok, type Result } from '@forgeax/engine/types';
import { DOOR_SET, FRAME, HANDLE, LEAF, RIVETS, WINDOW } from './threshold-parts.ts';
import { THRESHOLD } from './threshold-layout.ts';

type P2 = readonly [number, number];
type V3 = readonly [number, number, number];
type Rgb = readonly [number, number, number];
const t3 = (v: V3): [number, number, number] => [v[0], v[1], v[2]];

const PAINT = 'door-paint';
const STEEL = 'door-steel';
const NORMALS = { mode: 'weighted', bevelBorrow: 60 } as const;
const D = THRESHOLD.door;
const HALF = D.width / 2;

const rect = (x0: number, y0: number, x1: number, y1: number): P2[] => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];

function settle(m: Model, angle = 60): Model {
  const hard = sel.edges.dihedral('>', angle);
  if (m.count(hard) > 0) m.markSharp(hard);
  return m;
}

function box(size: V3, center: V3, slot: string, bevel = 0): Model {
  const m = model();
  m.box({ size: t3(size), center: t3(center), material: slot });
  if (bevel > 0) m.bevel(sel.edges.dihedral('>', 80), { width: bevel, segments: 1 });
  return settle(m);
}

/**
 * A plate in the leaf's plane: `outline` and `holes` in (z, y), from x = `back` toward -X
 * `depth` thick, its arrises chamfered.
 */
function leafPlate(outline: readonly P2[], holes: readonly (readonly P2[])[], back: number, depth: number, slot: string, bevel: number): Model {
  const m = model();
  m.extrudePolygon({ points: outline, depth, material: slot, ...(holes.length > 0 ? { holes } : {}) });
  if (bevel > 0) {
    m.markSharp(sel.edges.all(), false);
    m.bevel(sel.edges.dihedral('>', 80), { width: bevel, segments: 1 });
  }
  // Outline X to +Z, the extrusion to -X.
  m.rotate(sel.all(), 'y', -90);
  m.translate(sel.all(), [back, 0, 0]);
  return settle(m);
}

/** A round bar along `points`, capped. */
function rod(points: readonly V3[], radius: number, slot: string, sides = 10): Model {
  const m = model();
  const circle: P2[] = [];
  for (let i = 0; i < sides; i++) circle.push([Math.cos((i / sides) * Math.PI * 2) * radius, Math.sin((i / sides) * Math.PI * 2) * radius]);
  const a = points[0] as V3;
  const b = points[1] as V3;
  const upright = Math.abs(b[1] - a[1]) > 0.9 * Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
  m.sweep({ profile: circle, path: points.map(t3), caps: true, sharpAngle: 70, material: slot, ...(upright ? { up: [1, 0, 0] as [number, number, number] } : {}) });
  return m;
}

/** A low dome head on the outer face at (z, y), standing out from x. */
function rivet(x: number, z: number, y: number, radius: number, slot: string): Model {
  const m = model();
  m.sphere({ radius, widthSegments: 10, heightSegments: 5 });
  m.assign(sel.all(), slot);
  m.scale(sel.all(), [0.55, 1, 1]);
  m.translate(sel.all(), [x, y, z]);
  return m;
}

// ---- leaf --------------------------------------------------------------------------------

/** The leaf: plate, raised border, framed window, rivets, hinge straps and the handle. */
export function buildLeaf(): Model {
  const m = model();
  const y0 = LEAF.y0;
  const y1 = LEAF.y0 + LEAF.height;
  const z0 = 0.02;
  const z1 = LEAF.width;
  const face = LEAF.face;
  const proud = face - 0.018;
  // The plate itself, the window cut through it.
  const win = rect(WINDOW.z0, WINDOW.y0, WINDOW.z1, WINDOW.y1);
  m.append(leafPlate(rect(z0, y0, z1, y1), [win], LEAF.back, LEAF.back - face, PAINT, 0.008));
  // Raised border of flat bar round the edge, and a mid rail.
  const bar = 0.085;
  m.append(leafPlate(rect(z0, y0, z1, y1), [rect(z0 + bar, y0 + bar, z1 - bar, y1 - bar)], face, 0.018, PAINT, 0.005));
  m.append(leafPlate(rect(z0 + bar, 0.98, z1 - bar, 1.06), [], face, 0.012, PAINT, 0.004));
  // The window's own frame: a heavy angle ring standing well proud, and its bead inside.
  const ring = 0.055;
  m.append(leafPlate(rect(WINDOW.z0 - ring, WINDOW.y0 - ring, WINDOW.z1 + ring, WINDOW.y1 + ring), [win], face, 0.03, PAINT, 0.006));
  m.append(leafPlate(rect(WINDOW.z0, WINDOW.y0, WINDOW.z1, WINDOW.y1), [rect(WINDOW.z0 + 0.016, WINDOW.y0 + 0.016, WINDOW.z1 - 0.016, WINDOW.y1 - 0.016)], LEAF.back - 0.02, 0.04, PAINT, 0.003));
  // Rivets: rows along the border and round the window frame.
  for (const [z, y] of RIVETS) m.append(rivet(proud, z, y, 0.014, PAINT));
  for (let z = WINDOW.z0 - ring / 2; z <= WINDOW.z1 + ring / 2 + 1e-6; z += (WINDOW.z1 - WINDOW.z0 + ring) / 4)
    for (const y of [WINDOW.y0 - ring / 2, WINDOW.y1 + ring / 2]) m.append(rivet(face - 0.03, z, y, 0.011, PAINT));
  for (let y = WINDOW.y0; y <= WINDOW.y1 + 1e-6; y += (WINDOW.y1 - WINDOW.y0) / 3)
    for (const z of [WINDOW.z0 - ring / 2, WINDOW.z1 + ring / 2]) m.append(rivet(face - 0.03, z, y, 0.011, PAINT));
  // Hinge straps across the leaf from the knuckles, bolted through.
  for (const y of HINGES) {
    m.append(box([0.016, 0.1, 0.36], [proud - 0.008, y, 0.2], STEEL, 0.003));
    for (const dz of [0.07, 0.17, 0.27, 0.34]) m.append(rivet(proud - 0.016, dz, y, 0.012, STEEL));
    // Knuckle on the hinge line outside the face, with collars.
    m.append(rod([[-0.05, y - 0.13, 0], [-0.05, y + 0.13, 0]], 0.034, STEEL, 14));
    for (const s of [-1, 1]) m.append(rod([[-0.05, y + s * 0.13, 0], [-0.05, y + s * 0.145, 0]], 0.026, STEEL, 14));
    m.append(box([0.05, 0.24, 0.05], [-0.03, y, 0.035], STEEL, 0.004));
  }
  // Lever handle on a long escutcheon, on both faces: a heavy bar that reads from the walkway.
  for (const [x, dir] of [[proud, -1], [LEAF.back, 1]] as const) {
    m.append(box([0.022, 0.44, 0.13], [x + dir * 0.011, HANDLE.y, HANDLE.z], STEEL, 0.005));
    m.append(rod([[x + dir * 0.022, HANDLE.y + 0.06, HANDLE.z], [x + dir * 0.095, HANDLE.y + 0.06, HANDLE.z]], 0.026, STEEL, 14));
    m.append(rod([[x + dir * 0.095, HANDLE.y + 0.06, HANDLE.z + 0.016], [x + dir * 0.105, HANDLE.y + 0.05, HANDLE.z - 0.27]], 0.022, STEEL, 14));
    m.append(rod([[x + dir * 0.018, HANDLE.y - 0.1, HANDLE.z], [x + dir * 0.034, HANDLE.y - 0.1, HANDLE.z]], 0.02, STEEL, 12));
    for (const dy of [-0.16, 0.16]) m.append(rivet(x + dir * 0.02, HANDLE.z, HANDLE.y + dy, 0.009, STEEL));
  }
  // Lock case on the leaf edge.
  m.append(box([LEAF.back - face - 0.02, 0.26, 0.01], [(face + LEAF.back) / 2, HANDLE.y, z1 + 0.005], STEEL, 0.002));
  return m;
}

/** Heights of the three hinges. */
export const HINGES = [0.32, 1.18, 2.04] as const;

// ---- frame -------------------------------------------------------------------------------

/**
 * The frame in site coordinates: a steel lining on both jambs and the head of the reveal,
 * the stop the leaf closes on, and the hinge blades. Round 36: no flange lapping the wall
 * face; the 10 cm flange round the opening read as a thick blue frame (concept: the door
 * sits in a bare concrete reveal).
 */
export function buildFrame(): Model {
  const m = model();
  const deep = DOOR_SET + 0.16;
  const t = 0.014;
  // Jamb and head linings: channels with their flanges toward the room.
  for (const s of [-1, 1]) {
    m.append(box([deep, D.height, t], [deep / 2, D.height / 2, s * (HALF - t / 2)], STEEL, 0.003));
    // Stop: a bar the leaf closes against, set behind the leaf.
    m.append(box([0.045, D.height - FRAME, FRAME], [DOOR_SET + 0.09, (D.height - FRAME) / 2, s * (HALF - t - FRAME / 2)], STEEL, 0.004));
  }
  m.append(box([deep, t, D.width], [deep / 2, D.height - t / 2, 0], STEEL, 0.003));
  m.append(box([0.045, FRAME, D.width - 2 * t], [DOOR_SET + 0.09, D.height - t - FRAME / 2, 0], STEEL, 0.004));
  // A threshold plate.
  m.append(box([deep, 0.02, D.width], [deep / 2, 0.01, 0], STEEL, 0.003));
  // Round 39: the face flange, a slim steel frame set flush in the wall (concept: an 8 cm
  // dark steel border round the opening, no concrete surround). 1 cm proud, dark paint.
  const lip = 0.08;
  for (const s of [-1, 1]) m.append(box([0.012, D.height + lip, lip], [-0.004, (D.height + lip) / 2, s * (HALF + lip / 2)], STEEL, 0.002));
  m.append(box([0.012, lip, D.width + 2 * lip], [-0.004, D.height + lip / 2, 0], STEEL, 0.002));
  // Hinge blades welded to the jamb, and bolt heads on the flange.
  for (const y of HINGES) m.append(box([0.16, 0.24, 0.012], [DOOR_SET - 0.07, y, -HALF + t + 0.006], STEEL, 0.002));
  return m;
}

// ---- surfaces ----------------------------------------------------------------------------

// A weathered grey-blue: saturated blue read as fresh paint under the blue-hour sky.
// Round 41: a step paler and bluer (0.075 / 0.088 / 0.1 before): the concept's plate is a mid blue-grey.
// Round 45: paler (0.088 / 0.104 / 0.122 before): the concept's leaf is a mid blue-grey plate
// that reads lighter than the wall beside it; ours read dark rust-brown.
const ENAMEL: Rgb = [0.13, 0.148, 0.155];
const ENAMEL_OLD: Rgb = [0.17, 0.178, 0.182];
// Dark oxide primer: a red one read pink through the flaked coat in the lamp light.
const PRIMER: Rgb = [0.085, 0.045, 0.028];
/** The frame: plain grey steel. */
const FRAME_GREY: Rgb = [0.055, 0.05, 0.045];
const RUST_BRIGHT: Rgb = [0.24, 0.09, 0.028];
const RUST_DARK: Rgb = [0.05, 0.024, 0.013];
const STEEL_BARE: Rgb = [0.3, 0.3, 0.29];
const RUN: Rgb = [0.12, 0.05, 0.02];
const GRIME: Rgb = [0.02, 0.022, 0.02];
/** The leaf's free edge: dark handled steel. */
const EDGE_WORN: Rgb = [0.03, 0.029, 0.028];

/**
 * Layered blue-grey enamel over steel: an older paler coat shows where the top coat has
 * flaked, red primer under both; rust blooms up from the bottom edge where water sits,
 * breaks out on arrises and round rivets, and runs down below them.
 */
function doorPaint(s: SurfaceSession, m: Model, size: number, density: number, seed: number, frame: boolean): SurfaceTextures {
  const baked = s.bake(m, { size, slots: frame ? [STEEL] : [PAINT, STEEL], ao: { size: size / 2, samples: 16, distance: 0.08 }, curvatureWidth: 0.008 });
  const at = baked.position;
  const noise = (frequency: number | Rgb, k: number, octaves = 3) => at.fbm({ frequency, octaves, seed: seed + k });
  const px = (metres: number) => Math.max(2, Math.round(density * metres));
  const large = noise(1.8, 1);
  const patch = noise(9, 2, 4);
  const fine = noise(60, 3);
  const grain = noise(220, 4, 1);
  const up = baked.worldNormal.along([0, 1, 0]).range(0, 1);
  const height = at.along([0, 1, 0]);
  /** 1 at the bottom edge: water stands at the foot of a door and wicks up. */
  // Round 41: the leaf's rust line gone by 0.6 m (was 1.25): the lower half read as one orange
  // sheet; the concept's plate stays blue-grey with a ragged band at the foot.
  const foot = height.range(frame ? 0.45 : 0.6, 0.0, 0.6);
  // Round 41: rust down the hinge side, where water runs off the strap knuckles (concept), in
  // vertical tongues; the leaf is built with its hinge line at z = 0.
  const hinge = frame ? foot.times(foot.invert()) : at.along([0, 0, 1]).range(0.34, 0.0, 1.4).times(noise([5, 0.9, 5], 11).range(0.3, 0.7).remap(0, 1, 0.45, 1));
  // Round 41: the free edge faces the eye and the open sky: dark worn steel, not a lit blue
  // stripe (both round 40 reviews).
  const freeEdge = frame ? hinge : baked.worldNormal.along([0, 0, 1]).range(0.55, 0.9);
  const edge = baked.curvature.range(0.56, 0.74);
  const cavity = baked.ao.invert();
  const crevice = cavity.range(0.25, 0.75);
  const seep = cavity.blur(px(0.015)).range(0.12, 0.7);
  const knocked = noise(6, 8).range(0.42, 0.58).remap(0, 1, 0.3, 1);
  // Damage in [0, 1]; the top coat breaks at 0.57.
  // Rust breaks out all over the leaf in islands, not only along its foot.
  // Round 41: smaller islands (0.38 before) and a fine pitting speckle in their place, so the
  // plate keeps its rust detail without the orange patches.
  const islands = noise(4.5, 9, 4).range(0.5, 0.75);
  const pits = fine.range(0.62, 0.8).times(grain.range(0.45, 0.7));
  let damage = patch.remap(0, 1, 0, 0.3).blend(islands, 'add', { opacity: frame ? 0.38 : 0.26 }).blend(pits, 'add', { opacity: frame ? 0 : 0.42 });
  damage = damage.blend(fine, 'add', { opacity: 0.16 }).blend(large, 'add', { opacity: 0.14 });
  damage = damage.blend(edge.times(knocked), 'add', { opacity: 0.3 }).blend(crevice, 'add', { opacity: 0.16 });
  damage = damage.blend(foot, 'add', { opacity: frame ? 0.45 : 0.62 }).blend(seep, 'add', { opacity: 0.08 });
  if (!frame) damage = damage.blend(hinge, 'add', { opacity: 0.34 });
  // Round 41: the leaf's top coat breaks earlier (0.55 before), so the old paler coat shows in
  // a mottle across the plate as in the concept, while rust keeps to the foot, hinge and pits.
  const topCoat = frame ? damage.range(0.55, 0.58) : damage.range(0.46, 0.5);
  const underCoat = damage.range(0.62, 0.65);
  const rust = damage.range(0.68, 0.72);
  const deep = damage.range(0.76, 0.9);
  const bare = rust.times(edge.range(0.6, 0.95)).times(fine.range(0.5, 0.62));
  // Runs: rust carried down from rivets, seams and the rust line, stretched down the face.
  const streak = noise([50, 1.6, 50], 5).range(0.6, 0.78);
  const runs = streak.times(islands.blur(px(0.04)).range(0.2, 0.7).max(seep.blur(px(0.03)).range(0.08, 0.5).max(rust.blur(px(0.05)).range(0.1, 0.6)).max(foot.range(0.1, 0.5)))).times(height.range(0.0, 1.8));
  // Round 41: rust spots and pinholes over the whole plate and tongues down the hinge side,
  // laid directly (concept: a fine scatter of rust dots, streaks under them).
  const spots = noise([40, 26, 40], 12, 3).range(0.7, 0.8).max(pits.range(0.25, 0.55));
  const tongues = hinge.range(0.3, 0.75).times(noise([40, 1.2, 40], 13).range(0.42, 0.68));
  const spotRuns = noise([60, 2.2, 60], 14).range(0.62, 0.8).times(spots.blur(px(0.02)).range(0.05, 0.4).max(tongues.blur(px(0.03)).range(0.1, 0.5)));
  const chalk = streak.times(noise([40, 2, 40], 6).range(0.5, 0.7)).times(large.range(0.4, 0.8));
  // Round 43: mottled corrosion across the whole leaf (concept: brown-grey blotches and rust
  // stains over the blue-grey plate, not only a band at the foot): mid-size patches of dull
  // oxide with rust in their cores and short runs below them.
  const mottle = noise([7, 5, 7], 15, 4).range(0.44, 0.64).times(noise(22, 16).range(0.35, 0.65).remap(0, 1, 0.5, 1));
  const mottleCore = mottle.range(0.55, 0.95).times(fine.range(0.4, 0.7));
  const mottleRuns = noise([45, 1.8, 45], 17).range(0.58, 0.78).times(mottle.blur(px(0.04)).range(0.15, 0.6));
  const grime = cavity.range(0.15, 0.7).remap(0, 1, 0, 0.8).blend(up.times(patch), 'add', { opacity: 0.3 });
  // The frame was painted a darker grey than the leaf.
  const base: Rgb = frame ? FRAME_GREY : ENAMEL;
  const chalkTone: Rgb = frame ? [0.13, 0.13, 0.128] : [ENAMEL[0] * 1.35 + 0.02, ENAMEL[1] * 1.3 + 0.02, ENAMEL[2] * 1.25 + 0.02];
  const oldTone: Rgb = frame ? [0.11, 0.11, 0.108] : ENAMEL_OLD;
  return s
    .stack(size)
    // Matt enough not to mirror the pink dawn sky: glossy enamel read pink and the frame blue.
    .layer({ color: base, roughness: 0.72, height: 0.55, heightMap: grain.remap(0, 1, 0.92, 1.08) })
    .layer({ color: chalkTone, roughness: 0.8, height: 0.55, mask: chalk, opacity: 0.6 })
    .layer({ color: oldTone, roughness: 0.75, height: 0.48, mask: topCoat, opacity: 0.95 })
    .layer({ color: PRIMER, roughness: 0.7, height: 0.42, mask: underCoat, opacity: 0.9 })
    // Round 45: the mottle a grey-brown dulling of the blue, its rust cores low on the leaf (0.85 /
    // 0.8 / 0.55 of brown and rust everywhere turned the leaf rust-orange; concept: rust at the
    // foot and hinges, a cleaner blue-grey upper leaf with fine specks and runs).
    .layer({ color: [0.11, 0.1, 0.09], roughness: 0.84, height: 0.47, heightMap: fine.remap(0, 1, 0.8, 1.2), mask: mottle.times(height.range(1.9, 0.6).remap(0, 1, 0.35, 1)), opacity: frame ? 0 : 0.5 })
    .layer({ color: [0.16, 0.07, 0.026], roughness: 0.88, height: 0.4, mask: mottleCore.times(height.range(1.4, 0.3)), opacity: frame ? 0 : 0.5 })
    .layer({ color: RUN, roughness: 0.78, height: 0.5, mask: mottleRuns, opacity: frame ? 0 : 0.3 })
    .layer({ color: RUST_BRIGHT, roughness: 0.86, height: 0.3, heightMap: fine.remap(0, 1, 0.5, 1.5), roughnessMap: grain.remap(0, 1, 0.92, 1.08), mask: rust })
    .layer({ color: RUST_DARK, roughness: 0.92, height: 0.22, mask: rust.times(deep.max(fine.range(0.45, 0.75))), opacity: 0.85 })
    .layer({ color: STEEL_BARE, roughness: 0.38, metallic: 1, height: 0.3, mask: bare })
    .layer({ color: RUN, roughness: 0.75, height: 0.5, mask: runs, opacity: 0.85 })
    .layer({ color: RUST_BRIGHT, roughness: 0.86, height: 0.32, heightMap: fine.remap(0, 1, 0.6, 1.4), mask: spots.max(tongues), opacity: frame ? 0 : 0.9 })
    .layer({ color: RUN, roughness: 0.75, height: 0.5, mask: spotRuns, opacity: frame ? 0 : 0.7 })
    .layer({ color: EDGE_WORN, roughness: 0.8, height: 0.5, mask: freeEdge.times(rust.invert().remap(0, 1, 0.35, 1)), opacity: frame ? 0 : 0.85 })
    .layer({ color: GRIME, roughness: 0.7, height: 0.5, mask: grime, opacity: 0.6 })
    .occlusion(baked.ao, 0.8)
    .textures({ relief: 1.6 });
}

// ---- publication -------------------------------------------------------------------------

export const DOOR_OUTPUT_KEYS: readonly string[] = [
  'mesh/door-leaf',
  'mesh/door-frame',
  ...['leaf', 'frame'].flatMap((set) => ['albedo', 'normal', 'orm'].map((map) => `texture/door/${set}-${map}`)),
  ...[PAINT, STEEL].map((slot) => `material/leaf-${slot}`),
  `material/frame-${STEEL}`,
].sort();

function publish(
  m: Model,
  name: 'leaf' | 'frame',
  size: number,
  seed: number,
  guid: (key: string) => AssetGuidValue,
  text: (key: string) => string,
  out: Record<string, Asset>,
): Result<true, { readonly code: string; readonly expected: string }> {
  m.uv.project({ mode: 'box', scale: 1 });
  const packed = m.uv.pack({ resolution: size, padding: 6 });
  const density = (packed.diagnostics ?? [])
    .map((d) => (d.detail as { metrics?: { texelsPerMeter?: number } } | undefined)?.metrics?.texelsPerMeter)
    .find((v) => v !== undefined) ?? size / 2;
  const finished = m.finish({ key: `door-${name}`, normals: NORMALS });
  if (!finished.ok) return finished;
  const mesh = finished.value[`mesh/door-${name}`] as MeshAsset;
  const textures = composeSurface((s) => doorPaint(s, m, size, density, seed, name === 'frame'));
  if (!textures.ok) return textures;
  out[`texture/door/${name}-albedo`] = textures.value.baseColor;
  out[`texture/door/${name}-normal`] = textures.value.normal;
  out[`texture/door/${name}-orm`] = textures.value.orm;
  for (const slot of name === 'frame' ? [STEEL] : [PAINT, STEEL]) {
    out[`material/${name}-${slot}`] = Materials.standard({
      baseColor: slot === STEEL && name === 'leaf' ? [0.42, 0.44, 0.46, 1] : [1, 1, 1, 1],
      baseColorTexture: text(`texture/door/${name}-albedo`),
      normalTexture: text(`texture/door/${name}-normal`),
      metallicRoughnessTexture: text(`texture/door/${name}-orm`),
      occlusionTexture: text(`texture/door/${name}-orm`),
      metallic: 1,
      roughness: 1,
      // The edges facing the twilight sky mirrored the blue panorama: the frame and the leaf's
      // edge read as blue paint. A lower dielectric reflectance keeps them grey steel.
      specular: 0.25,
    });
  }
  out[`mesh/door-${name}`] = {
    ...mesh,
    materialSlots: (mesh.materialSlots ?? []).map((slot) => ({
      slotName: slot.slotName,
      sourceKey: `highlands:door:${name}:${slot.slotName}`,
      defaultMaterial: guid(`material/${name}-${slot.slotName}`),
    })),
  };
  return ok(true);
}

export function doorAssetsResult(
  guid: (key: string) => AssetGuidValue,
  text: (key: string) => string,
  atlas: number,
): Result<Record<string, Asset>, { readonly code: string; readonly expected: string }> {
  const out: Record<string, Asset> = {};
  const leaf = publish(buildLeaf(), 'leaf', atlas, 3100, guid, text, out);
  if (!leaf.ok) return leaf;
  const frame = publish(buildFrame(), 'frame', atlas / 2, 3200, guid, text, out);
  if (!frame.ok) return frame;
  return ok(out);
}

/** The door as a cooked job: threshold-door.pack.ts publishes it, the build plugin registers it. */
export const DOOR_JOB: AssetsJob<{ readonly atlas: number }> = {
  kind: 'assets',
  name: 'highlands-door',
  // The cache key must follow the helpers and recipes, not only the text of `build`.
  fingerprint: moduleDigest(import.meta.url),
  build: ({ atlas }, { packageId }) =>
    doorAssetsResult(
      (key) => AssetGuid.derive(packageId, key),
      (key) => AssetGuid.format(AssetGuid.derive(packageId, key)),
      atlas,
    ),
};
