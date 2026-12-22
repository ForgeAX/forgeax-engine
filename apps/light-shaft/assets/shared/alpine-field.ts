import { fbm2, gradient2, hash, mix, ridged2, smooth, value2 } from './prng.ts';

const crest = (x: number) => 15 + 2.3 * Math.sin((x - 22) / 34);

// [x, elevation, slope]. Broad rounded alpine dome with left shoulder saddle and sweeping lower-right apron.
const profile = [
  [-240, 54, 0.22],
  [-155, 82, 0.16],
  [-114, 85.4, 0.01],
  [-78, 86.2, 0.15],
  [-44, 95.4, 0.20],
  [-22, 99.0, 0.12],
  [-3, 101.2, 0.0],
  [11, 99.8, -0.22],
  [28, 91.2, -0.62],
  [70, 63.5, -0.58],
  [120, 38.5, -0.40],
  [182, 18.5, -0.22],
  [240, 6.0, -0.12],
];

function ridgeTop(x: number) {
  for (let i = 1; i < profile.length; i++) {
    const [x1, y1, m1] = profile[i];
    if (x > x1) continue;
    const [x0, y0, m0] = profile[i - 1];
    const span = x1 - x0, t = (x - x0) / span;
    return y0 + (y1 - y0) * t * t * (3 - 2 * t)
      + span * t * (1 - t) * ((1 - t) * m0 - t * m1);
  }
  return 6.0;
}

// Fold-free monotonic radial dome projection with slender Nyquist-safe (1.9m-2.6m) powdery snow chutes
// and organic rocky breakup, matching UE 5.7 Fig 1 rock-to-snow ratio with zero grid staircase artifacts.
function drainage(x: number, distance: number) {
  const apex = -10;
  const spread = 1 + 0.0078 * distance;
  const x0 = apex + (x - apex) / spread;
  const warp = 3.8 * gradient2(x0 / 26, distance / 44)
    + 2.1 * fbm2(x0 / 10.5 + 5.2, distance / 15.5, 4)
    + 0.90 * (fbm2(x / 5.2 + 1.7, distance / 6.0, 3) - 0.5);
  const u = x0 + warp / Math.pow(spread, 0.45);
  const down = distance + 3.4 * gradient2(x0 / 20, distance / 28);

  const spacing = 27;
  const basin = Math.round(u / spacing);
  const invSpread = Math.pow(spread, -0.80);

  let gully = 0;
  let carve = 0;

  for (let i = basin - 1; i <= basin + 1; i++) {
    const center = spacing * i + 8.0 * (hash(i, 12) - 0.5);
    const offset = u - center;
    const absOff = Math.abs(offset);
    const head = 3 + 11 * hash(i, 4);
    const onset = smooth(head - 2, head + 10, down);

    // Broad smooth erosion trough (~5.2m half-width) -> smooth vertex normals.
    const carveW = 5.2 * invSpread;
    carve = Math.max(carve, onset * (1 - smooth(0, carveW, absOff)));

    // Slender, crisp snow chute with Nyquist-safe ~2.2m powdery scree edge (~3 vertices wide).
    const pulse = 0.72 + 0.56 * value2(i * 1.9, down / 18);
    const coreW = 0.65 * pulse * invSpread;
    const skirtW = (1.95 + 0.75 * pulse) * invSpread;
    const core = 1 - smooth(coreW * 0.22, skirtW, absOff);
    gully = Math.max(gully, onset * Math.pow(core, 1.45));

    // Long Y-forking downslope braided snow tributaries.
    for (const side of [-1, 1]) {
      for (let tier = 0; tier < 2; tier++) {
        const joinDown = 16 + tier * 46 + 26 * hash(i, side + 2, tier + 1);
        const branchSpan = 52 + 58 * hash(i, side + 2, tier + 5);
        const delta = down - joinDown;
        if (delta > 0 && delta < branchSpan) {
          const forkRate = (0.092 + 0.086 * hash(i, side + 2, tier + 9)) * invSpread * Math.sqrt(spread);
          const forkOffset = side * delta * forkRate + 1.1 * invSpread * gradient2(i * 2.7 + side, down / 20);
          const taper = smooth(0, 8, delta) * smooth(branchSpan, branchSpan * 0.18, delta);
          const brSkirt = (1.60 + 0.62 * taper) * invSpread;
          const rill = Math.pow(1 - smooth(0.14 * invSpread, brSkirt, Math.abs(offset - forkOffset)), 1.45);
          gully = Math.max(gully, 0.88 * taper * rill);
          carve = Math.max(carve, 0.52 * taper * (1 - smooth(0, 3.6 * invSpread, Math.abs(offset - forkOffset))));
        }
      }
    }
  }

  // Subtle wispy diagonal secondary snow filaments across mid/lower rock faces.
  const diagA = ridged2((x0 + 0.17 * down) / 18, down / 40, 3);
  const diagB = ridged2((x0 - 0.15 * down) / 14.5 + 4.3, down / 32, 3);
  const secondary = Math.max(
    smooth(0.62, 0.93, diagA) * 0.50,
    smooth(0.68, 0.95, diagB) * 0.38,
  ) * smooth(14, 52, down);

  return { gully: Math.max(gully, secondary), carve };
}

export function alpineField(x: number, z: number) {
  const d = z - crest(x),
    distance = Math.abs(d);
  const valley = smooth(160, 230, x);
  const u = x + 0.20 * d + 8 * fbm2(x / 44, z / 56, 4);
  const v = d - 0.10 * x + 6 * fbm2(z / 46 + 7, x / 56, 3);
  const rock = 0.55 * ridged2(u / 50, v / 60, 4) + 0.45 * fbm2(u / 24 + 3.1, v / 28, 3);
  const { gully, carve } = drainage(x, distance);
  const relief = smooth(0, 22, distance);
  const rightApron = 1 - 0.27 * smooth(30, 138, x);
  const fall = distance * (d > 0 ? 0.62 * rightApron : 0.90) * (1 - 0.78 * valley);
  const base = smooth(0, 16, distance) * (1 - 0.72 * valley);
  const shoulder = (rock - 0.54) * (0.4 + 2.6 * base) - 0.85 * base * carve;
  const ledge = ridged2((u - 0.6 * v) / 28, (v + 0.24 * u) / 16, 3);
  const face = (rock - 0.52) * (1.0 + 5.2 * relief)
    - carve * (0.35 + 1.50 * relief)
    + 0.80 * relief * (ledge - 0.55);
  const h = ridgeTop(x) + 21 * (1 - valley) - fall
    + mix(shoulder, face, smooth(1, 7, d) * (1 - valley));
  return { h, gully, rock };
}
export const alpineHeightAt = (x: number, z: number) => alpineField(x, z).h;

export const pineModelHeight = 20;
export const alpineRidgePines = [
  [-53, 32.5, 0, 0.8],
  [-28, 34.5, 1, 3.3],
  [-5, 36.5, 2, 4.7],
  [1.8, 39, 1, 1.4],
  [7.8, 34, 0, 5.1],
  [13.0, 35.5, 2, 2.6],
].map(([x, height, variant, yaw]) => {
  const z = crest(x);
  return { x, y: alpineHeightAt(x, z), z, height, variant, yaw };
});

// Steep rounded cliff-dome left massif + subtle compact mid-left peeking crag tip.
export const leftSummits = [
  [-372, 180, -234],
  [-338, 195, -236],
  [-142, 165, -185],
];
// Multi-layered backlit right alpine range matching UE 5.7 Fig 1 skyline & golden valley ridges.
export const rightSummits = [
  [215, 114, -185],
  [254, 174, -355],
  [336, 166, -390],
  [365, 142, -242],
  [448, 166, -360],
  [485, 168, -505],
];
