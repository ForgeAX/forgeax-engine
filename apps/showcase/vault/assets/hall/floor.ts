/**
 * The pump hall's wet stone floor, built the way production wet-surface materials are
 * (Unreal's wetness/puddle functions, Lagarde's "Water drop 2b: dynamic rain and its effects"):
 *
 * 1. Old flagstones laid in courses of uneven width across the hall, each course cut into slabs
 *    of uneven length and broken bond; joints sunken, corners broken, cracks that run on across
 *    several slabs.
 * 2. One height field in metres: the slabs (barely out of level, so wetness never follows the
 *    slab grid) plus a low-frequency settlement of the bed and authored hollows at the concept's
 *    pools.
 * 3. A water level. Where it stands above the height there is a puddle (so water collects in
 *    the low spots and runs along the joints next to them, never as noise blotches); the
 *    puddle's surface is flat water: dark albedo, roughness 0.02, the normal flattened to up.
 * 4. A wet film above the water line: darker and glossier than the stone. Along the lamp line
 *    the whole aisle carries it, so the lamps draw one continuous glossy streak between the pools.
 * 5. The rest is dark stone under a damp film; its tone varies only in broad stains (water
 *    tide marks, oil, rust run-off, grime) that cross the slabs, never slab by slab.
 *
 * Coordinates: the floor is projected in object space (the hall's centre at z = 0) with one
 * texture tile every `FLOOR_TILE` metres; the top projection maps texture rows to object x and
 * columns to object z, so the recipe's (u, v) is (x, z) / `FLOOR_TILE`, wrapped.
 */
import { clamp01, fbm2, gradient2, hash2, mix, smoothstep } from './noise.ts';

export const FLOOR_TILE = 18;
/** The hall's centre z in world space: object z = world z - CENTRE_Z. */
const CENTRE_Z = -18;
/** The lamp line's x (world = object): the wettest, glossiest strip of the aisle. */
const LAMP_LINE_X = 2.5;

/** Damp-film roughness of the dry stone, outside SSR's grain band (0.25 to 0.35). */
// Round 43: 0.42 (from 0.2): the dry stone between the pools is matt, so the floor reads as wet
// and dry areas instead of one mirror sheet.
export const DRY_ROUGHNESS = 0.42;
// Round 45: 0.04 (from 0.13): at 0.13 the film round the pools blurred the lit haze into a
// milky beige veil; the concept's wet tile mirrors crisply between the puddles.
const FILM_ROUGHNESS = 0.04;
// Round 43: 0.035 (from 0.02): the pools mirror the row and lamps, the booth a little softer.
const WATER_ROUGHNESS = 0.035;

/**
 * Hollows in the slab bed (world x, world z, radius m, depth m): the concept's pools. The near
 * pool in front of the hero's plinth (frame x 0 to 900, y 990 to 1080) mirrors the plinth and
 * its railing; the others sit beside and under the lamp line so the streak runs through pools.
 */
const HOLLOWS: readonly (readonly [number, number, number, number])[] = [
  [-1.5, 22.4, 1.3, 0.0055],
  [-4.4, 23.9, 0.7, 0.004],
  [0.9, 20.0, 1.0, 0.004],
  [3.2, 15.6, 1.0, 0.004],
  [1.6, 11.2, 1.3, 0.0045],
  [3.6, 6.4, 0.9, 0.0035],
  [-2.4, 13.2, 1.3, 0.004],
  [0.4, 2.0, 1.2, 0.004],
  // Round 40: the near field (frame x 0 to 900, y 900 to 1080) pools too.
  [0.6, 25.6, 1.1, 0.004],
  [2.2, 23.2, 0.8, 0.0035],
  // Round 41: more and larger pools across the aisle and toward the right-hand columns, so the
  // soaked floor mirrors the row, the columns and the lamps over much of its area.
  [4.6, 24.6, 1.4, 0.0045],
  [6.2, 19.8, 1.2, 0.004],
  [4.8, 16.8, 1.1, 0.004],
  [-0.6, 17.4, 1.2, 0.004],
  [5.6, 11.6, 1.3, 0.004],
  [-1.2, 8.4, 1.4, 0.004],
  [5.2, 3.6, 1.4, 0.004],
  [2.4, -1.8, 1.6, 0.004],
  [-0.6, 27.6, 1.3, 0.0045],
];

const wrapM = (m: number) => ((m % FLOOR_TILE) + FLOOR_TILE) % FLOOR_TILE;
/** Shortest wrapped difference along one tile axis. */
const dWrap = (a: number, b: number) => {
  const d = wrapM(a - b);
  return d > FLOOR_TILE / 2 ? d - FLOOR_TILE : d;
};

/** Cuts in [0, FLOOR_TILE] with pieces between `min` and `max` metres, from `seed`. */
function cuts(min: number, max: number, seed: number, offset = 0): number[] {
  const out: number[] = [];
  let at = offset;
  let k = 0;
  while (at < FLOOR_TILE + offset) {
    out.push(at);
    at += mix(min, max, hash2(k++, seed, 3));
  }
  // The last piece closes the tile: stretch it to the wrap so the tile still repeats.
  out.push(FLOOR_TILE + offset);
  if (out.length > 2 && FLOOR_TILE + offset - (out[out.length - 2] ?? 0) < min * 0.6) out.splice(out.length - 2, 1);
  return out;
}

/** Courses across the hall (along object x): uneven widths. */
const COURSES = cuts(0.9, 1.7, 401);
/** Each course's slab joints along the hall: uneven lengths and a broken bond. */
const SLABS = COURSES.slice(0, -1).map((_, i) => cuts(1.0, 2.1, 411 + i, hash2(i, 5, 7) * 1.2));

/** Index of the piece of `edges` holding `p` (edges ascend; p is wrapped into their span). */
function pieceOf(edges: readonly number[], p: number): number {
  const first = edges[0] ?? 0;
  const q = first + wrapM(p - first);
  let k = 0;
  while (k < edges.length - 2 && q >= (edges[k + 1] ?? 0)) k++;
  return k;
}

interface Slab {
  readonly i: number;
  readonly j: number;
  /** Distance to the nearest joint, metres. */
  readonly edge: number;
  /** Position inside the slab, 0 to 1 on each axis. */
  readonly fx: number;
  readonly fz: number;
}

function slabAt(X: number, Z: number): Slab {
  const i = pieceOf(COURSES, X);
  const x0 = COURSES[i] ?? 0;
  const x1 = COURSES[i + 1] ?? FLOOR_TILE;
  const row = SLABS[i] ?? [0, FLOOR_TILE];
  const j = pieceOf(row, Z);
  const z0 = row[j] ?? 0;
  const z1 = row[j + 1] ?? FLOOR_TILE;
  const qz = z0 + wrapM(Z - z0);
  const fx = (X - x0) / (x1 - x0);
  const fz = (qz - z0) / (z1 - z0);
  const edge = Math.min(X - x0, x1 - X, qz - z0, z1 - qz);
  return { i, j, edge, fx, fz };
}

/** How much the lamp line's wet film covers object x (1 on the line, 0 a few metres off). */
export function lampFilm(x: number): number {
  return smoothstep(1.9, 0.7, Math.abs(dWrap(x, LAMP_LINE_X)));
}

/** Water level (m) by object x: the lamp line's strip stands wettest, the walls driest. */
function waterLevel(x: number): number {
  const d = Math.abs(dWrap(x, LAMP_LINE_X - 1));
  // Round 40: 0.4 mm higher (from -2.2 / -2.6 mm): more and larger pools.
  // Round 44: a millimetre lower: the bed's swell had joined the pools into one mirror sheet
  // across the aisle; now the water stands in the hollows as separate puddles.
  return mix(-0.0022, -0.0026, smoothstep(2.4, 7.0, d));
}

export interface FloorTexel {
  /** Stone height in metres (the bed, before water). */
  readonly stone: number;
  /** Standing water, 0 to 1. */
  readonly puddle: number;
  /** Wet film above the water line, 0 to 1. */
  readonly margin: number;
  /** Joint or crack: grime and water line, 0 to 1. */
  readonly groove: number;
  readonly chip: number;
  /** Soaked stone just outside a pool's shore, 0 to 1. */
  readonly fringe: number;
  /** This slab's own tone, 0 to 1. */
  readonly slab: number;
}

/** The floor at object (x, z) metres. */
export function floorAt(x: number, z: number): FloorTexel {
  const X = wrapM(x);
  const Z = wrapM(z);
  const s = slabAt(X, Z);
  // Each slab sits a hair high or low and out of level: a quarter of a millimetre, so the water
  // line follows the bed's settlement, not the slab grid.
  let h = (hash2(s.i, s.j, 11) - 0.5) * 0.0005;
  h += (hash2(s.i, s.j, 13) - 0.5) * 0.0005 * (s.fx - 0.5) + (hash2(s.i, s.j, 17) - 0.5) * 0.0005 * (s.fz - 0.5);
  // The bed has settled: a broad swell a few metres across, and a finer one.
  h += fbm2((X / FLOOR_TILE) * 4, (Z / FLOOR_TILE) * 4, 3, 201, 4) * 0.0042;
  h += fbm2((X / FLOOR_TILE) * 12, (Z / FLOOR_TILE) * 12, 3, 211, 12) * 0.0014;
  // Authored hollows, domain-warped so no pool is an ellipse.
  const wx = fbm2((X / FLOOR_TILE) * 9, (Z / FLOOR_TILE) * 9, 2, 221, 9) * 0.6;
  const wz = fbm2((X / FLOOR_TILE) * 9 + 5.1, (Z / FLOOR_TILE) * 9, 2, 223, 9) * 0.6;
  for (const [hx, hz, r, depth] of HOLLOWS) {
    const dx = dWrap(X + wx, hx);
    const dz = dWrap(Z + wz, hz - CENTRE_Z);
    const q = (dx * dx + dz * dz) / (r * r);
    if (q < 9) h -= depth * Math.exp(-q * q * 0.6);
  }
  // Joints: a sunken, rounded groove; the arrises are worn and the joint width wanders.
  const jw = 0.012 + 0.008 * (fbm2(X * 1.5, Z * 1.5, 2, 233, FLOOR_TILE * 1.5) * 0.5 + 0.5);
  const joint = smoothstep(jw, jw * 0.3, s.edge);
  h -= joint * 0.0012 + smoothstep(0.06, 0.0, s.edge) * 0.0004;
  // Cracks run across slabs and joints alike, gathered where the bed moved most.
  // Cracks are zero lines of a warped gradient noise (long, wandering), kept to where the bed moved.
  const jag = fbm2((X / FLOOR_TILE) * 60, (Z / FLOOR_TILE) * 60, 2, 239, 60) * 0.05;
  const crackZone = smoothstep(-0.05, 0.3, fbm2((X / FLOOR_TILE) * 3, (Z / FLOOR_TILE) * 3, 2, 235, 3));
  const crackA = smoothstep(0.016, 0.004, Math.abs(gradient2((X / FLOOR_TILE) * 6 + jag, (Z / FLOOR_TILE) * 6 - jag, 231, 6)));
  const crackB = smoothstep(0.012, 0.003, Math.abs(gradient2((X / FLOOR_TILE) * 13 - jag, (Z / FLOOR_TILE) * 13 + jag, 237, 13)));
  const crackLine = Math.max(crackA * crackZone, crackB * smoothstep(0.3, 0.6, crackZone) * 0.6);
  h -= crackLine * 0.0028;
  // Broken corners: one or two corners of many slabs have spalled into a ragged dish.
  const cornerX = hash2(s.i, s.j, 29) < 0.5 ? s.fx : 1 - s.fx;
  const cornerZ = hash2(s.i, s.j, 31) < 0.5 ? s.fz : 1 - s.fz;
  const chipped = smoothstep(0.5, 0.58, hash2(s.i, s.j, 23));
  const ragged = fbm2(X * 4, Z * 4, 3, 241, FLOOR_TILE * 4) * 0.09;
  const chip = chipped * smoothstep(0.26, 0.17, Math.hypot(cornerX, cornerZ) + ragged);
  h -= chip * 0.0032;
  // Round 42: some slabs are broken right across: a straight-ish fracture through the slab, a
  // hair low on one side, so the pieces hold water differently.
  const broken = hash2(s.i, s.j, 43) > 0.7 ? 1 : 0;
  const ang = hash2(s.i, s.j, 47) * Math.PI;
  const across = (s.fx - 0.5) * Math.cos(ang) + (s.fz - 0.5) * Math.sin(ang) + (hash2(s.i, s.j, 53) - 0.5) * 0.4 + jag * 0.6;
  const fracture = broken * smoothstep(0.014, 0.004, Math.abs(across));
  h -= fracture * 0.0025 + broken * (across > 0 ? 0.0006 : 0);
  // The worn face undulates a little (a few centimetres across): relief for the normal only, so
  // the shore stays one clean line. It breaks and stretches the lamps' streak as on real wet stone.
  // Round 43: half the relief (0.00012 -> 0.00006): it drew sparkle noise over the gloss.
  const pit = fbm2((X / FLOOR_TILE) * 220, (Z / FLOOR_TILE) * 220, 2, 251, 220) * 0.00006;
  // Along the lamp line the film carries shallow ripples running across the hall (crests along
  // x): their normals tilt only toward and away from the camera, so the planar mirror smears
  // each lamp down the aisle into one continuous streak, as a wet film does.
  const rx = fbm2((X / FLOOR_TILE) * 8, (Z / FLOOR_TILE) * 8, 2, 255, 8) * 0.06;
  const ripple =
    Math.sin(((Z + rx) / 0.13) * Math.PI * 2) * 0.6 +
    Math.sin(((Z - rx * 1.7) / 0.21) * Math.PI * 2 + 1.3) * 0.8 +
    fbm2((X / FLOOR_TILE) * 30, (Z / FLOOR_TILE) * 120, 2, 257, 30) * 0.9;
  const streakRelief = lampFilm(X) * ripple * 0.0003;

  const level = waterLevel(X);
  // Round 42: the shore wanders at two scales and fades over a wider depth band, so pools end
  // in a ragged soft edge instead of a stamped one.
  const shore = fbm2((X / FLOOR_TILE) * 70, (Z / FLOOR_TILE) * 70, 3, 351, 70) * 0.0005 + fbm2((X / FLOOR_TILE) * 200, (Z / FLOOR_TILE) * 200, 2, 353, 200) * 0.00025;
  const depth = level - h + shore;
  const puddle = smoothstep(0.0, 0.0009, depth);
  // Round 40: the hall floor is wet almost everywhere: a broad film covers about four fifths of
  // it and dry patches are the exception (round 39's film only ringed the pools and the lamp line).
  // Round 43: the broad film covers about a third of the floor (was four fifths): damp patches
  // between dry stone, not one glossy sheet.
  // Round 45: the film covers about two thirds of the floor (was a third): the concept's floor is wet
  // tile with crisp reflections; dry rough stone at this grazing view reflected the lit haze as a
  // milky beige sheen.
  const sheet = 0.85 * smoothstep(-0.3, 0.05, fbm2((X / FLOOR_TILE) * 5 + 2.3, (Z / FLOOR_TILE) * 5, 3, 259, 5));
  const margin = Math.max(smoothstep(-0.0014, -0.0001, depth), lampFilm(X) * (0.75 + 0.25 * smoothstep(-0.003, -0.001, depth)), sheet);
  // A wet-darkened fringe a few centimetres round each pool, where the stone is soaked.
  const fringe = smoothstep(-0.0012, -0.0001, depth) * (1 - puddle);
  return { stone: h + pit + streakRelief, puddle, margin, fringe, groove: Math.max(joint, crackLine, fracture), chip, slab: hash2(s.i, s.j, 41) };
}

export interface FloorMaps {
  readonly size: number;
  /** Height for the normal map, metres; water surfaces are flat at their level. */
  readonly height: Float32Array;
  readonly albedo: Float32Array;
  readonly roughness: Float32Array;
  /** Texels per metre: the normal map's strength for heights in metres. */
  readonly texelsPerMetre: number;
}

/** Every floor map from one pass over the field; texel (col, row) is object (x = row, z = col). */
export function floorMaps(size: number): FloorMaps {
  const height = new Float32Array(size * size);
  const albedo = new Float32Array(size * size * 3);
  const roughness = new Float32Array(size * size);
  const m = FLOOR_TILE / size;
  for (let row = 0; row < size; row++) {
    const x = (row + 0.5) * m;
    const level = waterLevel(x);
    const film = lampFilm(x);
    for (let col = 0; col < size; col++) {
      const z = (col + 0.5) * m;
      const t = floorAt(x, z);
      const k = row * size + col;
      height[k] = mix(t.stone, level, t.puddle);
      const u = x / FLOOR_TILE;
      const v = z / FLOOR_TILE;
      // Dark slate-grey stone. Its tone changes only in broad stains that cross the slabs:
      // grime and oil (darker), dried tide marks and efflorescence (paler), rust run-off (warm).
      const mottle = fbm2(u * 40, v * 40, 3, 261, 40) * 0.5 + 0.5;
      const stain = fbm2(u * 3, v * 3, 4, 263, 3);
      const oil = smoothstep(0.15, 0.5, fbm2(u * 6 + 3.1, v * 6, 3, 265, 6));
      const tide = smoothstep(0.35, 0.65, fbm2(u * 5, v * 5 + 7.7, 3, 271, 5) * 0.5 + 0.5) * (1 - t.margin);
      const rust = smoothstep(0.3, 0.6, fbm2(u * 4 + 1.3, v * 8, 3, 273, 4)) * 0.6;
      // Round 39 (from round 38): near-black wet slate (0.03 read as grey tile beside the concept).
      let val = 0.03 * (1 + 0.55 * stain) * (0.8 + 0.4 * mottle);
      // Round 42: each slab its own stone, as laid flagstones are (a featureless dry field read as
      // one material); the broad stains still cross them.
      val *= 0.78 + 0.5 * t.slab;
      val *= 1 - 0.45 * oil;
      // Round 43: grime trodden into the dry stone between the pools, in patches a metre or so across.
      const dirt = smoothstep(0.05, 0.5, fbm2(u * 11 + 4.7, v * 11, 3, 267, 11)) * (1 - t.margin);
      val *= 1 - 0.4 * dirt;
      val = mix(val, 0.04, tide * 0.4);
      // Broken corners show paler stone; joints and cracks hold black grime.
      val = mix(val, 0.045, t.chip * 0.45);
      // Joints barely darker than the slab: black joint lines draw an even tile grid.
      val *= 1 - 0.55 * t.groove;
      // Wet stone darkens (porosity fills with water), standing water darkens further.
      // Round 40: the film now covers most of the floor; a lighter darkening (0.6 -> 0.78) keeps the floor mean.
      // Round 43: dry stone a third paler (it was crushed to black in the near field).
      // Round 45: 1.15 (from 1.4): the dry slabs read warm beige beside the concept's near-black tile.
      val *= mix(1.15, 0.75, t.margin) * mix(1, 0.72, t.fringe) * mix(1, 0.15, t.puddle);
      const warm = 0.5 + 0.5 * fbm2(u * 5, v * 5, 2, 281, 5);
      albedo[k * 3] = val * mix(0.97, 1.05, warm) * (1 + 0.35 * rust);
      albedo[k * 3 + 1] = val * (1 + 0.08 * rust);
      albedo[k * 3 + 2] = val * mix(1.07, 0.95, warm) * (1 - 0.2 * rust);
      // Damp film everywhere, glossier toward the water and along the lamp line, mirror-flat in
      // pools. Scuffs vary the film and tide marks dull it, in broad patches, never per slab.
      const scuff = fbm2(u * 14, v * 14, 3, 291, 14);
      // Round 42: joints and cracks hold grit, not film: they stay matt in the gloss, so the slab
      // pattern reads in the reflections.
      const dry = clamp01(DRY_ROUGHNESS + scuff * 0.1 + tide * 0.12 - oil * 0.05 + t.groove * 0.3);
      // The lamp line's film is rougher than the pool margins: a broad GGX lobe draws each lamp
      // out into one continuous streak down the aisle instead of a row of bulb reflections.
      const filmRough = mix(FILM_ROUGHNESS + scuff * 0.03, 0.22 + scuff * 0.04, film) + t.groove * 0.25;
      // Round 45: no scum term in the pools (round 44's rough patches read as a milky haze).
      roughness[k] = mix(mix(mix(dry, filmRough, t.margin), 0.05, t.fringe * 0.5), WATER_ROUGHNESS, t.puddle);
    }
  }
  return { size, height, albedo, roughness, texelsPerMetre: size / FLOOR_TILE };
}
