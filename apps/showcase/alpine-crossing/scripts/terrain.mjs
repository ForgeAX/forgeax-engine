// Bake height, slope and rock variation into ordinary sRGB albedo maps.
// All submitted objects use the Engine's Standard materials.
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { tiles } from './atlas.mjs';
import { clamp, ground, mix, noise, smooth } from './landscape.mjs';

const path = resolve(process.argv[2] ?? 'dist', 'data');
const size = 512;
function axis(p, stride, offset) {
  const start = p[offset],
    extent = p[offset + 120 * stride] - start;
  let cell = 0;
  return {
    start,
    extent,
    coords: Array.from({ length: size }, (_, i) => {
      const x = start + ((i + 0.5) * extent) / size;
      while (cell < 119 && p[offset + (cell + 1) * stride] < x) cell++;
      const a = p[offset + cell * stride];
      return [cell, (x - a) / (p[offset + (cell + 1) * stride] - a), x];
    }),
  };
}
// Keep the unpaved approach and the footpath to the church on the terrain
// itself. They follow the same height field and do not introduce decal depth bias.
function villagePath(x,z,grain) {
  if (x < 47 || x > 173 || z < -244 || z > -128) return 0;
  const street = Math.hypot(Math.max(0, 53-x,x-116),z+163+(x-74)*0.115);
  const lane = Math.hypot(Math.max(0,z+131,-208-z),x-81-(z+178)*0.089);
  const upper = Math.hypot(Math.max(0,105-x,x-168),z+193+(x-110)*0.178);
  const d = Math.min(street,lane,upper);
  return 1-smooth(1.45,2.65,d+0.23*grain);
}

const atlas = new Uint8Array(size * size * tiles * tiles * 4);
for (let j = -3; j < 3; j++)
  for (let i = -3; i < 3; i++) {
    const { positions, normals } = ground(i, j);
    const xx = axis(positions, 3, 0),
      zz = axis(positions, 3 * 121, 2);
    const out = new Uint8ClampedArray(size * size * 4);
    let n = 0;
    for (const [v, b, z] of zz.coords)
      for (const [u, a, x] of xx.coords) {
        const k = (u + 121 * v) * 3 + 1;
        const at = (arr) => mix(mix(arr[k], arr[k + 3], a), mix(arr[k + 363], arr[k + 366], a), b);
        const h = at(positions),
          slope = at(normals);
        const vein = noise(x * 0.19 + z * 0.09, h * 0.17 - z * 0.28),
          fleck = noise(x * 1.78, z * 1.55),
          ridge = noise(x * 0.04 + z * 0.009, h * 0.061 + z * 0.028);
        // Bedding follows elevation instead of projecting horizontal noise
        // down near-vertical faces. A gentle dip breaks up the contour lines.
        const strata = noise(x * 0.015 + z * 0.012, (h + 0.18 * x - 0.12 * z) * 0.17 + ridge);
        const rocks = 0.88 + ridge * 0.22 + vein * 0.16 + fleck * 0.11 + strata * 0.24;
        const field = noise(x * 0.012, z * 0.011);
        const grass =
          smooth(0.46, 0.88, slope + vein * 0.115 + ridge * 0.23) *
          smooth(0.4, 5, h) *
          (1 - smooth(96, 318, h));
        const snow =
          smooth(362, 473, h + field * 102 + ridge * 48 + vein * 35 + fleck * 10) *
          smooth(0.58, 0.89, slope + 0.09 * vein + 0.12 * strata + (h - 550) * 0.00065);
        const forest = 1 - 0.32 * smooth(36, 96, h) * smooth(-0.5, 0.47, field);
        const wet = 0.65 + 0.35 * smooth(0.2, 5, h);
        const channel = (rock, leaf, ice) =>
          clamp(
            mix(
              mix(
                rock * rocks,
                leaf * forest * (1 + field * 0.32 + vein * 0.14 + fleck * 0.16 + ridge * 0.1),
                grass,
              ),
              ice * (0.96 + 0.04 * rocks),
              snow,
            ) * wet,
            0,
            255,
          );
        const pathWeight = villagePath(x,z,vein);
        const paving = 1+fleck*0.12+vein*0.06;
        out[n++] = mix(channel(113, 100, 235), 150*paving, pathWeight);
        out[n++] = mix(channel(112, 122, 242), 128*paving, pathWeight);
        out[n++] = mix(channel(109, 63, 249), 101*paving, pathWeight);
        out[n++] = 255;
      }
    for (let y = 0; y < size; y++) {
      const k = ((j + tiles / 2) * size + y) * size * tiles + (i + tiles / 2) * size;
      atlas.set(out.subarray(y * size * 4, (y + 1) * size * 4), k * 4);
    }
  }
writeFileSync(resolve(path, 'alpine.rgba'), atlas);
writeFileSync(resolve(path, 'terrain.json'), JSON.stringify({ size: size * tiles }));
