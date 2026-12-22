import { definePack } from '@forgeax/engine/pack/source';
import { ok } from '@forgeax/engine/types';
import { PACKAGE_IDS } from '../shared/asset-refs.ts';
import { alpineField, leftSummits, rightSummits } from '../shared/alpine-field.ts';
import { Surface, cross, mesh, type V } from '../shared/mesh.ts';
import { fbm2, gradient2, hash, mix, ridged2, smooth, value2 } from '../shared/prng.ts';
import { surface, type Assets } from '../shared/surfaces.ts';

const id = PACKAGE_IDS.alpineTerrain;
type Sample = ReturnType<typeof alpineField>;

function ridgeSnow({ h, gully, rock }: Sample, hollow: number, slope: number, x: number, z: number) {
  const breakup = 0.65 * (fbm2(x / 6.0, z / 6.6, 4) - 0.5) + 0.35 * (fbm2(x / 3.0 + 4, z / 3.3, 2) - 0.5);
  const fineScree = ridged2((x + 0.26 * z) / 8.5, z / 11, 3);
  const channel = gully + 0.12 * smooth(-0.15, 1.25, hollow) + 0.16 * breakup * smooth(0.08, 0.55, gully);
  const primaryRibbon = smooth(0.24, 0.84, channel);
  const rockDust = 0.16 * smooth(0.66, 0.93, fineScree) * smooth(1.02, 0.46, slope) * smooth(30, 108, h);
  const crestFrost = 0.16 * smooth(0.58, 0.88, rock) * smooth(99, 118, h);
  return smooth(5, 16, h) * Math.min(1, Math.max(primaryRibbon, rockDust + crestFrost));
}

function mountainsLeft(peaks: number[][], x: number, z: number): Sample {
  let bestH = -250;
  let bestGully = 0;
  let bestRock = 0.5;
  const domeNoise = fbm2(x / 54, z / 62, 4);

  peaks.forEach(([px, py, pz], idx) => {
    const compact = idx === 2 ? 1.55 : 0.88;
    const dx = (x - px) * compact,
      dz = (z - pz) * (idx === 2 ? 1.30 : 0.86);
    const r = Math.hypot(dx, dz);
    // Branch-cut-free radial slope coordinates: crisp vertical cliff ribs & downward snow couloirs.
    const uSlope = dx / (1 + 0.0055 * r) + 3.2 * gradient2(x / 32 + idx, z / 36);
    const cliffRibs = ridged2(uSlope / 15.5, r / 68, 4);
    const couloirs = ridged2(uSlope / 8.2 + 2.3, r / 52, 4);
    const crownR = idx === 2 ? 15 : 38;
    const domeDrop = 0.78 * (Math.sqrt(r * r + crownR * crownR) - crownR * 0.74);
    const flankScale = smooth(8, 64, r);
    const crags = 18 * (domeNoise - 0.48) + 16 * flankScale * (cliffRibs - 0.54) - 11 * flankScale * (couloirs - 0.54);
    const cand = py - domeDrop + crags;
    if (cand > bestH) {
      bestH = cand;
      bestGully = 0.65 * couloirs + 0.35 * ridged2((x + 0.06 * z) / 8.5, z / 34, 3);
      bestRock = 0.50 * domeNoise + 0.50 * cliffRibs;
    }
  });
  return { h: bestH, gully: bestGully, rock: bestRock };
}

function mountainsRight(peaks: number[][], x: number, z: number): Sample {
  let bestH = -250;
  let bestGully = 0;
  let bestRock = 0.5;
  const macroRidge = fbm2((x + 0.22 * z) / 76, z / 84, 4);

  peaks.forEach(([px, py, pz], idx) => {
    const dx = (x - px) * 0.78,
      dz = (z - pz) * 0.86;
    const r = Math.hypot(dx, dz);
    // Continuous Cartesian radial-fanning alpine spurs & erosion chutes (zero atan2 branch-cut seams!).
    const uSlope = dx / (1 + 0.0048 * r) + 4.5 * gradient2(x / 40 + idx * 1.7, z / 44);
    const spurs = ridged2(uSlope / 22, r / 84, 4);
    const chutes = ridged2((uSlope + 0.16 * r) / 10.5 + idx, r / 60, 4);
    const domeDrop = 0.60 * (Math.sqrt(r * r + 34 * 34) - 23);
    const flankScale = smooth(10, 80, r);
    const crags = 22 * (macroRidge - 0.49) + 17 * flankScale * (spurs - 0.52) - 10.5 * flankScale * (chutes - 0.54);
    const cand = py - domeDrop + crags;
    if (cand > bestH) {
      bestH = cand;
      bestGully = 0.66 * chutes + 0.34 * ridged2((x + 0.32 * z) / 13.0, r / 48, 3);
      bestRock = 0.52 * macroRidge + 0.48 * spurs;
    }
  });
  return { h: bestH, gully: bestGully, rock: bestRock };
}

function landscape(
  cols: number,
  rows: number,
  left: number,
  front: number,
  width: number,
  depth: number,
  sample: (x: number, z: number) => Sample,
  terrain: 'ridge' | 'leftPeaks' | 'rightRange' | 'skirt' = 'ridge',
) {
  const dx = width / cols,
    dz = depth / rows,
    stride = cols + 1;
  const field = Array.from({ length: stride * (rows + 1) }, (_, i) =>
    sample(left + (i % stride) * dx, front - Math.floor(i / stride) * dz),
  );
  function sampleSnowCover(cell: Sample, hollow: number, slope: number, x: number, z: number) {
    const { h, gully } = cell;
    if (terrain === 'ridge' && h >= 5) return ridgeSnow(cell, hollow, slope, x, z);
    if (terrain === 'leftPeaks' && h >= 24) {
      const vertStripes = ridged2((x + 0.05 * z) / 8.0, z / 32, 3);
      const couloir = smooth(0.48, 0.78, 0.62 * gully + 0.38 * vertStripes + 0.24 * smooth(-0.3, 1.8, hollow));
      const summitCap = 0.72 * smooth(168, 194, h) * smooth(1.25, 0.42, slope);
      const ledgeSnow = 0.46 * smooth(0.84, 0.36, slope) * smooth(0.46, 0.80, vertStripes);
      return smooth(32, 68, h) * Math.min(1, Math.max(couloir * smooth(1.85, 0.65, slope), Math.max(summitCap, ledgeSnow)));
    }
    if (terrain === 'rightRange' && h >= 20) {
      const farPeak = smooth(-230, -325, z);
      const diagVeins = ridged2((x + 0.34 * z) / 12.0, (z - 0.16 * x) / 34, 3);
      const rawVein = 0.64 * gully + 0.36 * diagVeins + 0.22 * smooth(-0.2, 1.6, hollow);
      const couloir = smooth(mix(0.68, 0.52, farPeak), mix(0.90, 0.78, farPeak), rawVein);
      const crestVeins = 0.62 * farPeak * smooth(0.80, 0.32, slope) * smooth(0.50, 0.80, diagVeins) * smooth(134, 174, h);
      return smooth(30, 66, h) * Math.min(1, Math.max(couloir * smooth(1.60, 0.58, slope), crestVeins));
    }
    return 0;
  }

  function sampleTerrainTint(rock: number, snow: number, x: number, z: number): V {
    const ridge = terrain === 'ridge';
    const rockVar = (rock - 0.5) * (ridge ? 0.026 : 0.024);
    const moss = ridge ? 0.015 * smooth(0.30, 0.75, fbm2(x / 19, z / 19, 3)) : 0;
    const sunSide = ridge ? 0.018 * smooth(-8, 64, x) : 0;
    let rockR = 0.048 + rockVar * 0.90 + moss * 0.48 + sunSide * 1.18;
    let rockG = 0.054 + rockVar * 0.95 + moss * 1.05 + sunSide * 0.96;
    let rockB = 0.025 + rockVar * 0.52 + moss * 0.22 + sunSide * 0.24;
    let snowR = 0.46, snowG = 0.53, snowB = 0.62;
    if (terrain === 'leftPeaks') {
      rockR = 0.046 + rockVar; rockG = 0.053 + rockVar * 0.96; rockB = 0.036 + rockVar * 0.72;
      snowR = 0.64; snowG = 0.70; snowB = 0.75;
    } else if (terrain === 'rightRange') {
      rockR = 0.082 + rockVar * 1.1; rockG = 0.085 + rockVar * 1.05; rockB = 0.018 + rockVar * 0.32;
      snowR = 0.72; snowG = 0.71; snowB = 0.46;
    } else if (terrain === 'skirt') {
      rockR = 0.054; rockG = 0.056; rockB = 0.020;
    }
    return [
      mix(Math.max(0.016, rockR), snowR, snow),
      mix(Math.max(0.018, rockG), snowG, snow),
      mix(Math.max(0.010, rockB), snowB, snow),
    ];
  }

  const s = new Surface();
  const snowCover = new Float32Array(field.length);
  s.grid(cols, rows, (i, j) => {
    const k = j * stride + i,
      x = left + i * dx,
      z = front - j * dz;
    const cell = field[k];
    const l = field[k - (i ? 1 : 0)].h,
      r = field[k + (i < cols ? 1 : 0)].h;
    const b = field[k - (j ? stride : 0)].h,
      f = field[k + (j < rows ? stride : 0)].h;
    const du: V = [2 * dx, r - l, 0],
      dv: V = [0, f - b, -2 * dz];
    const slope = Math.hypot((r - l) / (2 * dx), (f - b) / (2 * dz));
    const hollow = i >= 2 && i <= cols - 2 && j >= 2 && j <= rows - 2
      ? (field[k - 2].h + field[k + 2].h + field[k - 2 * stride].h + field[k + 2 * stride].h) / 4 - cell.h
      : 0;
    const snow = sampleSnowCover(cell, hollow, slope, x, z);
    snowCover[k] = snow;
    s.vertex([x, cell.h, z], cross(du, dv), du, dv, x / 16, -z / 16, sampleTerrainTint(cell.rock, snow, x, z));
  });

  // Split only deep snow cores (> 0.85 avg) so powdery transition skirts stay 100% seamless on basalt.
  const ice = new Surface();
  const remap = new Map<number, number>();
  let keep = 0;
  for (let i = 0; i < s.indices.length; i += 3) {
    const a = s.indices[i],
      b = s.indices[i + 1],
      c = s.indices[i + 2];
    if (snowCover[a] + snowCover[b] + snowCover[c] < 2.55) {
      s.indices[keep++] = a;
      s.indices[keep++] = b;
      s.indices[keep++] = c;
    } else
      for (const index of [a, b, c]) {
        if (!remap.has(index)) {
          remap.set(index, remap.size);
          for (const [key, n] of [
            ['position', 3],
            ['normal', 3],
            ['tangent', 4],
            ['color', 4],
            ['uv', 2],
          ] as const)
            for (let t = 0; t < n; t++) ice[key].push(s[key][n * index + t]);
        }
        ice.indices.push(remap.get(index)!);
      }
  }
  s.indices.length = keep;
  return mesh(id, ice.indices.length ? { basalt: s, snow: ice } : { basalt: s });
}

export default definePack({
  schemaVersion: '2.0.0',
  packageId: id,
  name: 'Alpine / Snow ridge and cirques',
  build() {
    const out: Assets = {};
    for (const snow of [true, false])
      surface(out, id, snow ? 'snow' : 'basalt', snow ? 0.32 : 1.12, (u, v, x, y) => {
        const grain = hash(x, y);
        const macro = value2(u * 18, v * 28, 18, 28);
        const cracks = value2(u * 64 + macro * 2.5, v * 84, 64, 84);
        const micro = value2(u * 160, v * 180, 160, 180);
        const h = 0.42 * macro + 0.34 * cracks + 0.14 * micro + 0.10 * grain;
        const c = 1 - (1 - h) * (snow ? 0.10 : 0.28);
        return [c, c, c, h, (snow ? 0.58 : 0.91) + 0.08 * (grain - 0.5)];
      });
    out['mesh/ridge'] = landscape(576, 384, -215, 210, 440, 238, alpineField, 'ridge');
    out['mesh/peaks'] = landscape(
      176,
      132,
      -520,
      -60,
      450,
      300,
      (x, z) => mountainsLeft(leftSummits, x, z),
      'leftPeaks',
    );
    out['mesh/range'] = landscape(
      216,
      160,
      80,
      20,
      680,
      640,
      (x, z) => mountainsRight(rightSummits, x, z),
      'rightRange',
    );
    out['mesh/skirt'] = landscape(180, 48, -3600, 240, 7200, 3800, (x, z) => ({
      h: -175 + smooth(0, -1500, z) * (160 + 80 * ridged2(x / 180, z / 420)),
      rock: 0.5,
      gully: 0,
    }), 'skirt');
    return ok(out);
  },
});
