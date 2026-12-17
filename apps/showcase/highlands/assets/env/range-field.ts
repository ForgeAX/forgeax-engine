// The far range of shot 1 ("Approach") as an eroded heightfield: forested hills, a rocky
// middle ridge, the granite massif and a paler range behind it, 1 to 8 km from the eye.
// The terrain is under a kilometre across, so it carries the near forest; the skyline the
// concept paints stands kilometres away, where the atmosphere turns it blue and lighter.
//
// Pure module (noise only): the cooked job in range.ts runs it on the cook host, and a
// preview script can run it in plain Node. Everything is written in the camera's frame:
// `ahead` along the view axis and `right` of it, from the eye of the shot. Steps:
//   1. Uplift: summit envelopes placed where the concept puts them (bearing, distance and
//      elevation angle of the crest above the eye's horizon), cut by a warped ridged
//      multifractal into ridges and spurs.
//   2. Erosion on a regular grid: droplet hydraulic erosion carves couloirs and gullies and
//      leaves fans; a thermal pass sheds what stands steeper than rock holds and piles
//      scree below. A few hundred alternating iterations.
//   3. Paint: rock with dipping strata and dark gullies, scree, forest below the tree line,
//      snow by altitude, slope, curvature and wind (lee loading and cornices on crests).
//   4. Mesh: a polar grid about the eye (even in bearing, rows dense where faces stand),
//      quads the shot cannot see dropped.
import { clamp01, fbm2f, hash2, mix, ridged2f, smoothstep } from './noise.ts';

const DEG = Math.PI / 180;

/** The shot the range is composed for: eye position and the heading of the view axis (radians from +X toward +Z). */
export interface RangeView {
  readonly eye: readonly [number, number, number];
  readonly axis: number;
}

export const RANGE = Object.freeze({
  /** Distance band of the mesh from the eye, metres. */
  near: 1050,
  far: 8000,
  /** Bearing either side of the view axis the mesh covers (the frame shows about 31 degrees). */
  halfAngle: 38 * DEG,
  /** Erosion grid cell, metres: about two pixels at the massif's 4.5 km. */
  cell: 5,
  /** Mesh columns across the bearing band (1.6 px each in the shot). */
  columns: 1320,
  seed: 5150,
  /** Alternating erosion iterations, droplets per active cell over all of them, thermal every n-th. */
  iterations: 240,
  dropletsPerCell: 1.1,
  thermalEvery: 6,
});

/**
 * Round 42: the lake of shot 1 runs out to the range's near edge (approach-layout.ts
 * `RESERVOIR`), so the ground there falls to under the water (world y `y`) and rises over
 * `from` to `to` metres from the eye into the hills: a shore, not a cut edge standing at the
 * eye's height. Applied to the mesh after erosion, so the eroded field is unchanged.
 */
export const SHORE = Object.freeze({ y: -7.5, from: RANGE.near, to: RANGE.near + 420 });
/** Height after the shore drop at `r` metres from the eye, the weight on the field's own gradient, and the added slope along `r`. */
function shore(r: number, h: number): readonly [number, number, number] {
  const span = SHORE.to - SHORE.from;
  const t = clamp01((r - SHORE.from) / span);
  if (t >= 1) return [h, 1, 0];
  const k = t * t * (3 - 2 * t);
  const dk = (6 * t * (1 - t)) / span;
  return [mix(SHORE.y, h, k), k, (h - SHORE.y) * dk];
}

// ---- composition --------------------------------------------------------------------------

/** Crest elevation (deg above the eye's horizon) by bearing (deg right of the axis). */
type Crest = readonly (readonly [number, number])[];
function crestAt(c: Crest, b: number): number {
  let i = 1;
  while (i < c.length - 1 && (c[i] as readonly number[])[0] as number < b) i++;
  const p = c[i - 1] as readonly [number, number];
  const q = c[i] as readonly [number, number];
  return mix(p[1], q[1], smoothstep(p[0], q[0], b));
}

/** The massif's summits: bearing (deg), crest elevation (deg) and distance (m); the concept's horns. */
const MASSIF: readonly (readonly [number, number, number])[] = [
  [-36, 5.4, 5200], [-29, 6.0, 5000], [-22, 7.0, 4900], [-14.5, 8.8, 4700], [-9.5, 8.0, 4600],
  [-3.5, 10.2, 4400], [1.5, 8.8, 4300], [6.5, 7.6, 4600], [13.5, 8.3, 4500], [18.5, 7.5, 4800],
  [23, 6.8, 5100], [28.5, 4.7, 5300], [34, 4.4, 5500], [40, 3.6, 5700],
];
/** The middle ridge: dark rock and forest standing in front of the massif's foot. */
// Round 37: raised (was 1.7 to 2.9 degrees) so it stands over the terrain's forested far shore
// as its own layer, hazed between the hills and the massif (concept: ridges stepping back).
const MIDDLE: Crest = [[-44, 3.0], [-30, 3.9], [-18, 4.3], [-8, 3.5], [0, 2.9], [8, 3.1], [16, 3.9], [26, 4.6], [36, 4.0], [44, 3.2]];
/** The far range: pale peaks behind the massif, showing in its cols. */
// Low toward the sun (bearing 28, 5.4 degrees up): the disc stands on the skyline (concept).
const FAR: Crest = [[-44, 4.2], [-32, 6.4], [-24, 7.4], [-16, 6.6], [-6, 7.2], [6, 7.6], [14, 6.6], [21, 6.4], [28, 4.2], [36, 4.0], [44, 3.8]];
/** The forested hills nearest the lake. */
// Round 37: 1.8 to 2.9 degrees (was 0.9 to 1.6, hidden behind the terrain's far shore).
const HILLS: Crest = [[-44, 2.4], [-26, 2.7], [-12, 2.1], [0, 1.8], [12, 2.3], [24, 2.9], [44, 2.5]];

const smax = (a: number, b: number, k: number) => {
  const h = clamp01(0.5 + (0.5 * (a - b)) / k);
  return mix(b, a, h) + k * h * (1 - h);
};

/** Musgrave's ridged multifractal: sharp crests whose detail grows where the signal is high. */
function ridgedMF(x: number, z: number, octaves: number, seed: number): number {
  let sum = 0;
  let f = 1;
  let amp = 1;
  let weight = 1;
  let norm = 0;
  for (let o = 0; o < octaves; o++) {
    let n = 1 - Math.abs(fbm2f(x * f, z * f, 1, seed + o * 31));
    n *= n;
    n *= weight;
    weight = clamp01(n * 2);
    sum += n * amp;
    norm += amp;
    amp *= 0.5;
    f *= 2.07;
  }
  return sum / norm;
}

/** Pyramid distance (0 at the summit, 1 at radius): planar faces meeting in arêtes. */
function pyramid(dx: number, dz: number, rotation: number, faces: number): number {
  let d = 0;
  for (let f = 0; f < faces; f++) {
    const a = rotation + (f * Math.PI * 2) / faces;
    d = Math.max(d, dx * Math.cos(a) + dz * Math.sin(a));
  }
  return d;
}

interface Frame {
  readonly eye: readonly [number, number, number];
  readonly cos: number;
  readonly sin: number;
}
const frameOf = (v: RangeView): Frame => ({ eye: v.eye, cos: Math.cos(v.axis), sin: Math.sin(v.axis) });
/** World plan position of a point `ahead` and `right` of the eye. */
const planOf = (f: Frame, ahead: number, right: number): readonly [number, number] => [f.eye[0] + ahead * f.cos - right * f.sin, f.eye[2] + ahead * f.sin + right * f.cos];

/** Height of the crest line `elevation` degrees above the eye's horizon at `distance`. */
const crestHeight = (f: Frame, elevation: number, distance: number) => f.eye[1] + distance * Math.tan(elevation * DEG);

type Peak = readonly [ahead: number, right: number, top: number, radius: number, rotation: number, faces: number];
function massifPeaks(f: Frame): readonly Peak[] {
  const s = RANGE.seed;
  const out: Peak[] = [];
  MASSIF.forEach(([b0, e, r0], k) => {
    const j = (salt: number) => hash2(k, salt, s);
    const b = (b0 + (j(1) - 0.5) * 0.8) * DEG;
    const r = r0 + (j(2) - 0.5) * 400;
    const top = crestHeight(f, e, r);
    out.push([Math.cos(b) * r, Math.sin(b) * r, top, top * (1.25 + 0.3 * j(4)), j(5) * Math.PI * 2, j(6) < 0.5 ? 3 : 4]);
    // Round 37: two lower horns beside each summit, one nearer and one farther, so a summit
    // is a cluster of towers and not a single symmetric cone.
    for (const side of [-1, 1]) {
      const bs = b + side * (0.7 + 0.9 * j(20 + side)) * DEG;
      const rs = r + side * (250 + 300 * j(22 + side)) - 150;
      const ts = crestHeight(f, e * (0.72 + 0.14 * j(24 + side)), rs);
      out.push([Math.cos(bs) * rs, Math.sin(bs) * rs, ts, ts * (0.95 + 0.3 * j(26 + side)), j(28 + side) * Math.PI * 2, 3]);
    }
    // A lower shoulder in the col toward the next summit, set back a little.
    const next = MASSIF[k + 1];
    if (next !== undefined) {
      const bm = ((b0 + next[0]) / 2 + (j(7) - 0.5) * 1.2) * DEG;
      const rm = (r0 + next[2]) / 2 + 300 + j(8) * 500;
      const tm = crestHeight(f, Math.min(e, next[1]) * (0.66 + 0.12 * j(9)), rm);
      out.push([Math.cos(bm) * rm, Math.sin(bm) * rm, tm, tm * (1.7 + 0.4 * j(10)), j(11) * Math.PI * 2, 3]);
    }
  });
  return out;
}

/** A range along a crest line `D` metres out (wandering), `W` deep: profile times ridged detail. */
function band(f: Frame, crest: Crest, d: number, bDeg: number, D: number, W: number, wx: number, wz: number, wavelength: number, salt: number): number {
  const s = RANGE.seed + salt;
  const Dw = D + 0.35 * W * fbm2f(bDeg / 9, 0.5, 2, s + 1);
  const u = (d - Dw) / W;
  if (Math.abs(u) >= 1) return 0;
  const top = crestHeight(f, crestAt(crest, bDeg), Dw) - 0;
  const profile = (1 - u * u) ** 1.6;
  const detail = ridgedMF(wx / wavelength, wz / wavelength, 6, s + 2);
  return top * profile * (0.42 + 0.7 * detail);
}

/** Height before erosion, world metres, at a point `ahead` / `right` of the eye. */
function upliftAt(f: Frame, peaks: readonly Peak[], ahead: number, right: number): number {
  const d = Math.hypot(ahead, right);
  const bDeg = Math.atan2(right, ahead) / DEG;
  const [x, z] = planOf(f, ahead, right);
  const s = RANGE.seed;
  // Domain warp, so no ridge or flank runs straight.
  const wx = x + 220 * fbm2f(x / 1500, z / 1500, 3, s + 1);
  const wz = z + 220 * fbm2f(x / 1500, z / 1500, 3, s + 2);
  const wa = ahead + 180 * fbm2f(x / 1300, z / 1300, 3, s + 3);
  const wr = right + 180 * fbm2f(x / 1300, z / 1300, 3, s + 4);
  // Horns: mostly planar faces, a little rounded toward the foot; where two meet, a col.
  let massif = 0;
  for (const [pa, pr, top, radius, rotation, faces] of peaks) {
    const oa = wa - pa;
    const or = wr - pr;
    if (Math.abs(oa) > radius || Math.abs(or) > radius) continue;
    const q = mix(pyramid(oa, or, rotation, faces), Math.hypot(oa, or), 0.2) / radius;
    if (q >= 1) continue;
    massif = smax(massif, top * (1 - q) ** 1.15, 40);
  }
  // Spurs, arêtes and buttresses: ridged multifractal that grows with height.
  const rise = smoothstep(80, 420, massif);
  const rmf = ridgedMF(wx / 1300, wz / 1300, 7, s + 5);
  // Round 37: deeper arêtes and buttresses (0.32 / 0.5 read as smooth cones from 4.5 km).
  const rmfFine = ridgedMF(wx / 520, wz / 520, 5, s + 7);
  massif *= 1 - 0.42 * rise + 0.62 * rise * rmf + 0.16 * rise * (rmfFine - 0.5);
  const middle = band(f, MIDDLE, d, bDeg, 3000, 850, wx, wz, 1100, 20);
  const far = band(f, FAR, d, bDeg, 6900, 1100, wx, wz, 1500, 40);
  const hills = band(f, HILLS, d, bDeg, 1600, 620, wx, wz, 700, 60);
  // A low rolling floor between them, so no valley is a flat plain.
  const floor = 18 + 30 * smoothstep(1100, 5000, d) * (0.6 + 0.4 * fbm2f(wx / 600, wz / 600, 4, s + 6));
  let h = smax(smax(floor, hills, 40), smax(middle, smax(massif, far, 90), 70), 60);
  // Fade the bearing edges so nothing ends in a wall.
  h *= 1 - smoothstep(RANGE.halfAngle / DEG - 3, RANGE.halfAngle / DEG + 1, Math.abs(bDeg));
  return h;
}

/**
 * Round 42: ground height of the range at a world plan point before erosion, with the shore
 * drop: what the far shore's conifers (forest.ts) stand on. Erosion moves the low hills by a
 * metre or two, under a pixel at that distance.
 */
let cachedPeaks: { readonly key: string; readonly f: Frame; readonly peaks: readonly Peak[] } | undefined;
export function rangeGroundAt(view: RangeView, x: number, z: number): number {
  const key = `${view.eye.join()},${view.axis}`;
  if (cachedPeaks?.key !== key) {
    const f = frameOf(view);
    cachedPeaks = { key, f, peaks: massifPeaks(f) };
  }
  const { f, peaks } = cachedPeaks;
  const dx = x - f.eye[0];
  const dz = z - f.eye[2];
  const ahead = dx * f.cos + dz * f.sin;
  const right = -dx * f.sin + dz * f.cos;
  return shore(Math.hypot(ahead, right), upliftAt(f, peaks, ahead, right))[0];
}

// ---- the eroded field ---------------------------------------------------------------------

export interface RangeField {
  /** Grid origin in the camera frame (ahead, right of the eye), cell size and counts. */
  readonly a0: number;
  readonly r0: number;
  readonly cell: number;
  readonly na: number;
  readonly nr: number;
  /** Height, world metres; index `i * nr + j` with i along `ahead`. */
  readonly height: Float32Array;
  /** Water flux the droplets carried through each cell (gullies and couloirs). */
  readonly flow: Float32Array;
  /** Net material laid down (fans, scree), metres. */
  readonly deposit: Float32Array;
  readonly frame: RangeView;
  readonly stats: { readonly upliftMs: number; readonly hydraulicMs: number; readonly thermalMs: number; readonly droplets: number };
}

/** Deterministic random stream. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Normalized radial erosion brush of cell offsets [di, dj, weight]. */
function createErosionBrush(radius: number): [number, number, number][] {
  const brush: [number, number, number][] = [];
  let sum = 0;
  for (let dj = -radius; dj <= radius; dj++)
    for (let di = -radius; di <= radius; di++) {
      const w = Math.max(0, radius + 0.5 - Math.hypot(di, dj));
      if (w > 0) {
        brush.push([di, dj, w]);
        sum += w;
      }
    }
  for (const b of brush) b[2] /= sum;
  return brush;
}

function isInsideErosionGrid(i: number, j: number, lo: Int32Array, hi: Int32Array, na: number): boolean {
  return i >= 2 && i < na - 3 && j >= (lo[i] as number) + 2 && j <= (hi[i] as number) - 3;
}

/** Trace a single hydraulic erosion droplet across the scaled heightfield. */
function erodeDroplet(
  H: Float32Array,
  flow: Float32Array,
  deposit: Float32Array,
  lo: Int32Array,
  hi: Int32Array,
  na: number,
  nr: number,
  brush: readonly (readonly [number, number, number])[],
  startI: number,
  startJ: number,
): void {
  const inertia = 0.05;
  const capacity = 4;
  const minCapacity = 0.01;
  const erodeRate = 0.3;
  const depositRate = 0.3;
  const evaporate = 0.012;
  const gravity = 4;
  const maxLife = 60;
  let x = startI;
  let y = startJ;
  let dx = 0;
  let dy = 0;
  let speed = 1;
  let water = 1;
  let sediment = 0;
  for (let life = 0; life < maxLife; life++) {
    const ci = Math.floor(x);
    const cj = Math.floor(y);
    if (!isInsideErosionGrid(ci, cj, lo, hi, na)) break;
    const u = x - ci;
    const v = y - cj;
    const k = ci * nr + cj;
    const h00 = H[k] as number;
    const h01 = H[k + 1] as number;
    const h10 = H[k + nr] as number;
    const h11 = H[k + nr + 1] as number;
    const gx = (h10 - h00) * (1 - v) + (h11 - h01) * v;
    const gy = (h01 - h00) * (1 - u) + (h11 - h10) * u;
    const hOld = h00 * (1 - u) * (1 - v) + h10 * u * (1 - v) + h01 * (1 - u) * v + h11 * u * v;
    dx = dx * inertia - gx * (1 - inertia);
    dy = dy * inertia - gy * (1 - inertia);
    const len = Math.hypot(dx, dy);
    if (len < 1e-9) break;
    dx /= len;
    dy /= len;
    x += dx;
    y += dy;
    const ni = Math.floor(x);
    const nj = Math.floor(y);
    if (!isInsideErosionGrid(ni, nj, lo, hi, na)) break;
    const nu = x - ni;
    const nv = y - nj;
    const m = ni * nr + nj;
    const hNew = (H[m] as number) * (1 - nu) * (1 - nv) + (H[m + nr] as number) * nu * (1 - nv) + (H[m + 1] as number) * (1 - nu) * nv + (H[m + nr + 1] as number) * nu * nv;
    const dh = hNew - hOld;
    const cap = Math.max(-dh * speed * water * capacity, minCapacity);
    flow[k] = (flow[k] as number) + water * speed;
    if (sediment > cap || dh > 0) {
      const amount = dh > 0 ? Math.min(dh, sediment) : (sediment - cap) * depositRate;
      sediment -= amount;
      H[k] = h00 + amount * (1 - u) * (1 - v);
      H[k + nr] = h10 + amount * u * (1 - v);
      H[k + 1] = h01 + amount * (1 - u) * v;
      H[k + nr + 1] = h11 + amount * u * v;
      deposit[k] = (deposit[k] as number) + amount;
    } else {
      const amount = Math.min((cap - sediment) * erodeRate, -dh);
      for (const [di, dj, w] of brush) {
        const b = k + di * nr + dj;
        const take = Math.min(amount * w, Math.max(0, (H[b] as number) - hNew));
        H[b] = (H[b] as number) - take;
        deposit[b] = (deposit[b] as number) - take;
        sediment += take;
      }
    }
    speed = Math.sqrt(Math.max(0, speed * speed - dh * gravity));
    water *= 1 - evaporate;
  }
}

export function rangeField(view: RangeView, options: { readonly cell?: number; readonly iterations?: number } = {}): RangeField {
  const f = frameOf(view);
  const cell = options.cell ?? RANGE.cell;
  const tanEdge = Math.tan(RANGE.halfAngle + 2 * DEG);
  const a0 = RANGE.near - 150;
  const a1 = RANGE.far + 200;
  const rMax = a1 * tanEdge;
  const na = Math.ceil((a1 - a0) / cell) + 1;
  const nr = Math.ceil((2 * rMax) / cell) + 1;
  const r0 = -rMax;
  const height = new Float32Array(na * nr);
  // Active columns per row: the wedge plus a margin; outside it the field is never read.
  const lo = new Int32Array(na);
  const hi = new Int32Array(na);
  const peaks = massifPeaks(f);
  let t0 = performance.now();
  for (let i = 0; i < na; i++) {
    const ahead = a0 + i * cell;
    const half = ahead * tanEdge + 60;
    lo[i] = Math.max(1, Math.floor((-half - r0) / cell));
    hi[i] = Math.min(nr - 2, Math.ceil((half - r0) / cell));
    for (let j = lo[i] as number; j <= (hi[i] as number); j++) height[i * nr + j] = upliftAt(f, peaks, ahead, r0 + j * cell);
  }
  const upliftMs = performance.now() - t0;
  const flow = new Float32Array(na * nr);
  const deposit = new Float32Array(na * nr);
  const iterations = options.iterations ?? RANGE.iterations;
  // Droplet erosion in the classic unit system (heights about 1 over a few hundred cells,
  // Beyer 2015 / Lague): the field is scaled so a 45 degree face drops 1/160 per cell, run
  // with those parameters, and scaled back.
  const unit = 1 / (160 * cell);
  for (let k = 0; k < height.length; k++) height[k] = (height[k] as number) * unit;
  // Erosion brush, radius 2 cells.
  const brush = createErosionBrush(2);
  let active = 0;
  for (let i = 0; i < na; i++) active += (hi[i] as number) - (lo[i] as number) + 1;
  const total = Math.round(active * RANGE.dropletsPerCell * (cell / RANGE.cell) ** 2);
  const perIteration = Math.ceil(total / iterations);
  const random = rng(RANGE.seed);
  const H = height;
  let hydraulicMs = 0;
  let thermalMs = 0;
  // Thermal: rock stands to about 58 degrees, scree below 36; a cell steeper than the
  // talus sheds half the excess to its lowest neighbour.
  const talusRock = Math.tan(58 * DEG) * cell * unit;
  const thermal = () => {
    const t = performance.now();
    for (let i = 2; i < na - 2; i++) {
      for (let j = (lo[i] as number) + 1; j < (hi[i] as number); j++) {
        const k = i * nr + j;
        const h = H[k] as number;
        let low = k;
        let drop = 0;
        const n1 = k + 1;
        const n2 = k - 1;
        const n3 = k + nr;
        const n4 = k - nr;
        let d = h - (H[n1] as number);
        if (d > drop) { drop = d; low = n1; }
        d = h - (H[n2] as number);
        if (d > drop) { drop = d; low = n2; }
        d = h - (H[n3] as number);
        if (d > drop) { drop = d; low = n3; }
        d = h - (H[n4] as number);
        if (d > drop) { drop = d; low = n4; }
        // The talus loosens on ground that already carries debris.
        const talus = (deposit[k] as number) > 0.5 * unit ? talusRock * 0.55 : talusRock;
        if (drop > talus) {
          const m = (drop - talus) * 0.5;
          H[k] = h - m;
          H[low] = (H[low] as number) + m;
          deposit[low] = (deposit[low] as number) + m;
        }
      }
    }
    thermalMs += performance.now() - t;
  };
  for (let it = 0; it < iterations; it++) {
    t0 = performance.now();
    for (let n = 0; n < perIteration; n++) {
      // Spawn anywhere in the wedge, weighted to high ground (it is where rain makes couloirs).
      const pi = 2 + random() * (na - 6);
      const ii = Math.floor(pi);
      const pj = (lo[ii] as number) + 2 + random() * ((hi[ii] as number) - (lo[ii] as number) - 5);
      erodeDroplet(H, flow, deposit, lo, hi, na, nr, brush, pi, pj);
    }
    hydraulicMs += performance.now() - t0;
    if ((it + 1) % RANGE.thermalEvery === 0) thermal();
  }
  for (let k = 0; k < height.length; k++) {
    height[k] = (height[k] as number) / unit;
    deposit[k] = (deposit[k] as number) / unit;
  }
  return { a0, r0, cell, na, nr, height, flow, deposit, frame: view, stats: { upliftMs, hydraulicMs, thermalMs, droplets: perIteration * iterations } };
}

/** Bilinear sample of a field map at a point in the camera frame. */
function sample(F: RangeField, map: Float32Array, ahead: number, right: number): number {
  const x = Math.max(0, Math.min(F.na - 1.001, (ahead - F.a0) / F.cell));
  const y = Math.max(0, Math.min(F.nr - 1.001, (right - F.r0) / F.cell));
  const i = Math.floor(x);
  const j = Math.floor(y);
  const u = x - i;
  const v = y - j;
  const k = i * F.nr + j;
  return (
    (map[k] as number) * (1 - u) * (1 - v) +
    (map[k + F.nr] as number) * u * (1 - v) +
    (map[k + 1] as number) * (1 - u) * v +
    (map[k + F.nr + 1] as number) * u * v
  );
}

// ---- paint --------------------------------------------------------------------------------

interface Ground {
  readonly h: number;
  /** Gradient in the camera frame (d h / d ahead, d h / d right). */
  readonly ga: number;
  readonly gr: number;
  /** Laplacian over about 15 m and 50 m (positive in hollows). */
  readonly lapFine: number;
  readonly lapBroad: number;
  readonly flow: number;
  readonly deposit: number;
}

export function groundAt(F: RangeField, ahead: number, right: number): Ground {
  const c = F.cell;
  const h = sample(F, F.height, ahead, right);
  const S = (da: number, dr: number) => sample(F, F.height, ahead + da, right + dr);
  const ga = (S(c, 0) - S(-c, 0)) / (2 * c);
  const gr = (S(0, c) - S(0, -c)) / (2 * c);
  const e = 3 * c;
  const lapFine = (S(e, 0) + S(-e, 0) + S(0, e) + S(0, -e) - 4 * h) / (e * e);
  const E = 10 * c;
  const lapBroad = (S(E, 0) + S(-E, 0) + S(0, E) + S(0, -E) - 4 * h) / (E * E);
  // Flow and debris blurred over a few cells, so a couloir is a band, not a pixel line.
  let flow = 0;
  let deposit = 0;
  for (const [da, dr] of [[0, 0], [c, 0], [-c, 0], [0, c], [0, -c]] as const) {
    flow += sample(F, F.flow, ahead + da, right + dr);
    deposit += sample(F, F.deposit, ahead + da, right + dr);
  }
  return { h, ga, gr, lapFine, lapBroad, flow: flow / 5, deposit: deposit / 5 };
}

/** Linear albedo of the range from its eroded ground. */
export function paint(F: RangeField, f: Frame, ahead: number, right: number, g: Ground): readonly [number, number, number] {
  const s = RANGE.seed;
  const [x, z] = planOf(f, ahead, right);
  const d = Math.hypot(ahead, right);
  const slope = Math.hypot(g.ga, g.gr);
  const n1 = fbm2f(x / 160, z / 160, 4, s + 11);
  const n2 = fbm2f(x / 40, z / 40, 3, s + 12);
  // Couloirs: where the droplets ran (log of the flux), dark wet rock and debris.
  const gully = smoothstep(4.2, 6.2, Math.log1p(g.flow));
  const scree = smoothstep(1, 5, g.deposit) * (1 - smoothstep(0.7, 1.2, slope)) * smoothstep(200, 320, g.h);
  // Granite: grey, warmer in places; strata dip across the massif and band its faces.
  const dip = x * 0.12 - z * 0.07;
  const strata = Math.sin((g.h + dip) / 13 + 2.4 * fbm2f(x / 420, z / 420, 2, s + 13)) * 0.5 + 0.5;
  const strataFine = Math.sin((g.h + dip) / 4.1 + 1.5 * n2) * 0.5 + 0.5;
  const banding = 0.8 + 0.12 * smoothstep(0.35, 0.9, strata) - 0.08 * smoothstep(0.6, 0.95, strataFine);
  const tone = (0.66 + 0.22 * (n1 * 0.5 + 0.5) + 0.1 * n2) * banding;
  const steepDark = 1 - 0.25 * smoothstep(1.2, 2.6, slope);
  const rock = 0.2 * tone * steepDark * (1 - 0.5 * gully);
  let c: [number, number, number] = [rock * 0.98, rock, rock * 1.02];
  // Scree and fans: paler and warmer.
  const sc = 0.19 + 0.04 * n2;
  c = [mix(c[0], sc * 1.05, scree * 0.7), mix(c[1], sc, scree * 0.7), mix(c[2], sc * 0.92, scree * 0.7)];
  // Forest below the tree line, on ground gentle enough; thinner up the gullies' fans.
  const treeline = 360 + 70 * n1 + 40 * smoothstep(5000, 7000, d);
  const forest = (1 - smoothstep(treeline - 60, treeline + 30, g.h + 50 * n2)) * (1 - smoothstep(0.95, 1.5, slope + 0.25 * n2)) * (1 - 0.6 * scree);
  const clumps = fbm2f(x / 35, z / 35, 3, s + 14) * 0.5 + 0.5;
  const fg = 0.5 + 0.7 * clumps * clumps;
  // Round 37: greener (was 0.006, 0.05, 0.07): the hills' forest read teal-brown in the haze.
  c = [mix(c[0], 0.01 * fg, forest), mix(c[1], 0.06 * fg, forest), mix(c[2], 0.05 * fg, forest)];
  // Snow. Altitude sets where it can lie; slope where it holds (gentle ground, ledges);
  // hollows and couloirs fill, convex ribs and steep faces stay bare rock. Wind from the
  // west loads lee slopes and builds cornices just over the lee edge of crests.
  const snowline = 410 + 70 * n1 - 60 * smoothstep(5500, 7200, d);
  const alt = smoothstep(snowline - 90, snowline + 120, g.h);
  const hold = 1 - smoothstep(0.6, 1.1, slope + 0.15 * n2);
  const hollow = smoothstep(0.012, 0.05, g.lapFine) + 0.6 * smoothstep(0.004, 0.02, g.lapBroad);
  const rib = smoothstep(0.01, 0.05, -g.lapFine);
  const couloir = gully * (1 - smoothstep(1.6, 2.6, slope));
  // Wind toward the camera's right-and-ahead: a lee slope faces down-wind.
  const wind = [0.8, 0.6] as const;
  const lee = smoothstep(0.1, 0.6, (g.ga * wind[0] + g.gr * wind[1]) / Math.max(0.2, slope));
  const crest = smoothstep(0.05, 0.11, -g.lapFine) * smoothstep(0.4, 1.0, slope);
  const cornice = crest * lee * smoothstep(snowline, snowline + 140, g.h);
  let snow = alt * clamp01(hold * (0.8 - 0.7 * rib + 0.3 * lee) + 0.8 * hollow * (1 - smoothstep(1.1, 1.9, slope)) + couloir * 0.8);
  snow = Math.max(smoothstep(0.4, 0.7, snow + 0.12 * n2), cornice);
  const sn = 0.8 + 0.06 * n2;
  c = [mix(c[0], sn * 0.96, snow), mix(c[1], sn * 0.98, snow), mix(c[2], sn, snow)];
  // Morning mist lying in the valleys between the ranges (concept): pale where the ground
  // is low for its distance, in drifting banks.
  const bank = fbm2f(x / 700, z / 300, 3, s + 15) * 0.5 + 0.5;
  // Round 37: from 1.2 km (was 1.8) and lying level: each bank fills its valley up to a
  // height that drifts with the bank, so the hills' feet stand in it and their crests out
  // of it (concept: mist layered between the forested ridges).
  const level = 45 + 70 * bank + 120 * smoothstep(2200, 3600, d);
  const mist = smoothstep(1200, 1800, d) * (1 - smoothstep(level - 35, level, g.h)) * smoothstep(0.25, 0.6, bank) * 0.85;
  return [mix(c[0], 0.42, mist), mix(c[1], 0.45, mist), mix(c[2], 0.5, mist)];
}

// ---- mesh ---------------------------------------------------------------------------------

export interface RangeGrid {
  readonly position: Float32Array;
  readonly normal: Float32Array;
  readonly color: Float32Array;
  readonly uv: Float32Array;
  readonly indices: Uint32Array;
  readonly rows: number;
  readonly columns: number;
  readonly quads: number;
  readonly culled: number;
}

/** Row distances: about one grid cell apart over the massif, twice that over the near hills. */
function rowDistances(): Float64Array {
  const out: number[] = [];
  let d = RANGE.near;
  while (d < RANGE.far) {
    out.push(d);
    d *= 1 + (d < 2200 ? 0.0024 : 0.00115);
  }
  out.push(RANGE.far);
  return Float64Array.from(out);
}

/**
 * The range as a polar grid about the eye: even in bearing, rows dense where faces stand.
 * Quads the shot camera cannot see (behind a nearer crest by more than `cullMargin`
 * radians, about 30 px) are left out; a camera a few hundred metres from the eye sees the
 * same skyline within that margin.
 */
export function rangeMesh(F: RangeField, cullMargin = 0.018): RangeGrid {
  const f = frameOf(F.frame);
  const nc = RANGE.columns;
  const radius = rowDistances();
  const nr = radius.length - 1;
  const count = (nc + 1) * (nr + 1);
  const position = new Float32Array(count * 3);
  const normal = new Float32Array(count * 3);
  const color = new Float32Array(count * 4);
  const uv = new Float32Array(count * 2);
  const visible = new Uint8Array(count);
  const dTheta = (2 * RANGE.halfAngle) / nc;
  for (let i = 0; i <= nc; i++) {
    const b = -RANGE.halfAngle + dTheta * i;
    const cb = Math.cos(b);
    const sb = Math.sin(b);
    let horizon = -Infinity;
    for (let j = 0; j <= nr; j++) {
      const r = radius[j] as number;
      const ahead = cb * r;
      const right = sb * r;
      const g = groundAt(F, ahead, right);
      const k = j * (nc + 1) + i;
      const [x, z] = planOf(f, ahead, right);
      position[k * 3] = x;
      const [hy, lift, dr] = shore(r, g.h);
      position[k * 3 + 1] = hy;
      position[k * 3 + 2] = z;
      // Gradient from the camera frame to world plan (with the shore's own slope along r).
      const ga = g.ga * lift + dr * cb;
      const gr = g.gr * lift + dr * sb;
      const gx = ga * f.cos - gr * f.sin;
      const gz = ga * f.sin + gr * f.cos;
      const l = Math.hypot(gx, 1, gz);
      normal[k * 3] = -gx / l;
      normal[k * 3 + 1] = 1 / l;
      normal[k * 3 + 2] = -gz / l;
      const c = paint(F, f, ahead, right, g);
      color[k * 4] = c[0];
      color[k * 4 + 1] = c[1];
      color[k * 4 + 2] = c[2];
      color[k * 4 + 3] = 1;
      uv[k * 2] = x / 64;
      uv[k * 2 + 1] = z / 64;
      const elevation = (hy - F.frame.eye[1]) / r;
      if (elevation > horizon - cullMargin) visible[k] = 1;
      horizon = Math.max(horizon, elevation);
    }
  }
  const quads: number[] = [];
  let culled = 0;
  for (let j = 0; j < nr; j++)
    for (let i = 0; i < nc; i++) {
      const a = j * (nc + 1) + i;
      const b = a + nc + 1;
      if (!(visible[a] || visible[a + 1] || visible[b] || visible[b + 1])) {
        culled++;
        continue;
      }
      quads.push(a);
    }
  const indices = new Uint32Array(quads.length * 6);
  let o = 0;
  for (const a of quads) {
    const b = a + nc + 1;
    // Counter-clockwise seen from above.
    indices[o++] = a;
    indices[o++] = a + 1;
    indices[o++] = b;
    indices[o++] = a + 1;
    indices[o++] = b + 1;
    indices[o++] = b;
  }
  return { position, normal, color, uv, indices, rows: nr, columns: nc, quads: quads.length, culled };
}
