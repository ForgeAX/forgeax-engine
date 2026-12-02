// The bottom outlet at the dam's toe (dam-layout.ts `OUTLET`): the valve house, the jet it
// throws into the gorge and the boil where the jet lands. World metres relative to the
// outlet mouth, so the scene places every part at `outletMouth()`.
import { textureFrom } from '@forgeax/engine/modeling';
import type { Asset } from '@forgeax/engine/types';
import { DAM, OUTLET, outletLanding, outletMouth, RIVER } from './dam-layout.ts';
import { type Buffers, box, buffers, face } from './mesh-kit.ts';
import { clamp01, fbm2, mix, smoothstep, worley2 } from './noise.ts';

type V3 = [number, number, number];

/** The valve house: a block against the toe with a dark mouth and a steel lip. */
export function outletHouse(): { concrete: Buffers; shade: Buffers; steel: Buffers } {
  const concrete = buffers();
  const shade = buffers();
  const steel = buffers();
  const m = outletMouth();
  const bed = DAM.toeY - 4 - m[1];
  const top = OUTLET.mouth[1] / 2 + 3.2;
  const back = OUTLET.reach + 2;
  const half = OUTLET.width / 2;
  const [mw, mh] = OUTLET.mouth;
  // Front wall in pieces round the mouth, then the sides, top and a cornice.
  const fx = 0;
  const front: readonly (readonly [number, number, number, number])[] = [
    [-half, bed, half, -mh / 2],
    [-half, mh / 2, half, top],
    [-half, -mh / 2, -mw / 2, mh / 2],
    [mw / 2, -mh / 2, half, mh / 2],
  ];
  for (const [z0, y0, z1, y1] of front) face(concrete, [[fx, y0, z0], [fx, y0, z1], [fx, y1, z1], [fx, y1, z0]], [-1, 0, 0]);
  for (const s of [-1, 1]) face(concrete, [[fx, bed, s * half], [back, bed, s * half], [back, top, s * half], [fx, top, s * half]], [0, 0, s]);
  face(concrete, [[fx, top, -half], [back, top, -half], [back, top, half], [fx, top, half]], [0, 1, 0]);
  box(concrete, [0.6, top + 0.25, 0], [2.0, 0.5, OUTLET.width + 0.4]);
  // The conduit: a dark throat behind the mouth and a steel liner lip round it.
  for (const [p, n] of [
    [[[0, -mh / 2, -mw / 2], [1.6, -mh / 2, -mw / 2], [1.6, -mh / 2, mw / 2], [0, -mh / 2, mw / 2]], [0, 1, 0]],
    [[[0, mh / 2, -mw / 2], [1.6, mh / 2, -mw / 2], [1.6, mh / 2, mw / 2], [0, mh / 2, mw / 2]], [0, -1, 0]],
    [[[0, -mh / 2, -mw / 2], [1.6, -mh / 2, -mw / 2], [1.6, mh / 2, -mw / 2], [0, mh / 2, -mw / 2]], [0, 0, 1]],
    [[[0, -mh / 2, mw / 2], [1.6, -mh / 2, mw / 2], [1.6, mh / 2, mw / 2], [0, mh / 2, mw / 2]], [0, 0, -1]],
    [[[1.6, -mh / 2, -mw / 2], [1.6, -mh / 2, mw / 2], [1.6, mh / 2, mw / 2], [1.6, mh / 2, -mw / 2]], [-1, 0, 0]],
  ] as const) face(shade, p as unknown as V3[], n as unknown as V3);
  for (const s of [-1, 1]) {
    box(steel, [-0.06, 0, s * (mw / 2 + 0.06)], [0.16, mh + 0.24, 0.12]);
    box(steel, [-0.06, s * (mh / 2 + 0.06), 0], [0.16, 0.12, mw + 0.24]);
  }
  // A walkway bracket and rail over the mouth, as on a real valve house.
  box(steel, [-0.7, mh / 2 + 1.6, 0], [1.4, 0.08, OUTLET.width - 0.4]);
  return { concrete, shade, steel };
}

/** Centre of the jet at time t after it leaves the mouth, relative to the mouth. */
const jetAt = (t: number): V3 => [-OUTLET.speed * t, -4.905 * t * t, 0];

/**
 * The shells of the jet: [section scale at the mouth, growth by the landing, coverage, u offset].
 * A dense core that leaves the conduit at its own size, a veil that tears off it and a wide
 * thin spray that roars out round both, so the jet thickens toward the river.
 */
const JET_SHELLS: readonly (readonly [number, number, number, number])[] = [
  // Whole coverage per shell: the texture's own steep ramp tears them. Partial hashed
  // coverage keeps a dot grain under TSR (docs/feedback.md), so the wide spray shell is
  // gone and the spray is the outlet mist volumes.
  // Round 36: core and veil only, both cut out (no hashed coverage). The round 34 spray
  // shell (6.5 times the mouth by the landing) read from shot 2 as a broad white sheet
  // swinging toward the eye; the spray is the outlet mist volumes over the landing.
  [0.55, 1.3, 1, 0],
  [0.78, 2.4, 1, 0.37],
];

/**
 * The jet: water leaving the mouth flat and fast, widening and breaking up as it falls.
 * `v` runs 0 to 1 along the fall (jetTexture whitens and tears toward 1), `u` round the
 * section; vertex alpha scales each shell's coverage, so with the cutoff the outer shells
 * keep only the densest clots of jetTexture.
 */
export function outletJet(): Buffers {
  const out = buffers();
  const { t: fall } = outletLanding();
  const [mw, mh] = OUTLET.mouth;
  const steps = 32;
  const sides = 24;
  for (const [shell, grow, alpha, offset] of JET_SHELLS) {
    const base = out.position.length / 3;
    for (let i = 0; i <= steps; i++) {
      const s = i / steps;
      // The outer shells run on into the boil.
      const t = s * fall * (1.02 + offset * 0.1);
      const c = jetAt(t);
      const vx = -OUTLET.speed;
      const vy = -9.81 * t;
      const l = Math.hypot(vx, vy);
      const nrm: V3 = [-vy / l, vx / l, 0];
      // Across (Z) the jet fans out; in its own plane it thickens less.
      // Round 36: half the old fan across Z, so the jet falls as a column (concept: one
      // white fall), not a sheet broadside to shot 2.
      const a = (mw / 2) * shell * (1 + grow * 0.5 * (0.35 * s + 0.65 * s * s));
      const b = (mh / 2) * shell * (1 + grow * 0.7 * s);
      for (let k = 0; k <= sides; k++) {
        const ang = (k / sides) * Math.PI * 2;
        const ca = Math.cos(ang);
        const sa = Math.sin(ang);
        // Lumpy: bulges travel along the jet and differ round it.
        const wob = 1 + (0.15 + 0.35 * s) * Math.sin(ang * 3 + s * 9 + offset * 11) * Math.sin(ang * 5 - s * 6 + offset * 3) + 0.12 * s * Math.sin(s * 31 + ang * 2 + offset * 7);
        const p: V3 = [c[0] + nrm[0] * b * sa * wob, c[1] + nrm[1] * b * sa * wob, c[2] + a * ca * wob];
        const n: V3 = [(nrm[0] * sa) / b, (nrm[1] * sa) / b, ca / a];
        const nl = Math.hypot(n[0], n[1], n[2]) || 1;
        out.position.push(...p);
        out.normal.push(n[0] / nl, n[1] / nl, n[2] / nl);
        out.uv.push((k / sides) * 2 + offset, s);
        out.color.push(1, 1, 1, alpha * (1 - smoothstep(0.85, 1, s) * 0.3));
      }
    }
    for (let i = 0; i < steps; i++)
      for (let k = 0; k < sides; k++) {
        const a = base + i * (sides + 1) + k;
        const b = a + sides + 1;
        out.indices.push(a, b, a + 1, a + 1, b, b + 1);
      }
  }
  return out;
}

/**
 * The boil where the jet lands: a low dome of churned water and a wide foam skirt that
 * trails downstream. Relative to the mouth like the jet.
 */
export function outletBoil(): Buffers {
  const out = buffers();
  const land = outletLanding().at;
  const m = outletMouth();
  const cx = land[0] - m[0];
  const cy = RIVER.waterY - m[1] + 0.05;
  const cz = land[2] - m[2];
  const rings = 14;
  const sides = 28;
  // A dome that becomes a skirt: radius out to 13 m, stretched downstream, height falling off.
  const base = out.position.length / 3;
  for (let i = 0; i <= rings; i++) {
    const r = i / rings;
    for (let k = 0; k <= sides; k++) {
      const ang = (k / sides) * Math.PI * 2;
      const stretch = Math.cos(ang) < 0 ? 1.9 : 0.8;
      const radius = r * 12 * (1 + 0.15 * Math.sin(ang * 5 + r * 4));
      const x = cx + Math.cos(ang) * radius * stretch;
      const z = cz + Math.sin(ang) * radius;
      const y = cy + 1.6 * Math.exp(-r * r * 9) + 0.25 * Math.exp(-r * r * 2.5);
      const slope = -1.6 * 18 * r * Math.exp(-r * r * 9) / 12;
      const n: V3 = [-Math.cos(ang) * slope, 1, -Math.sin(ang) * slope];
      const nl = Math.hypot(n[0], n[1], n[2]);
      out.position.push(x, y, z);
      out.normal.push(n[0] / nl, n[1] / nl, n[2] / nl);
      out.uv.push((x - cx) / 26 + 0.5, (z - cz) / 26 + 0.5);
      out.color.push(1, 1, 1, 1);
    }
  }
  for (let i = 0; i < rings; i++)
    for (let k = 0; k < sides; k++) {
      const a = base + i * (sides + 1) + k;
      const b = a + sides + 1;
      out.indices.push(a, a + 1, b, a + 1, b + 1, b);
    }
  return out;
}

/**
 * The jet's water: a glassy grey-green core at the mouth that streaks, whitens and tears
 * into ragged clots toward v = 1. Tiles round the section (u). Alpha is a density in [0, 1]
 * that the cutoff and each shell's vertex alpha turn into coverage.
 */
export function jetTexture(size: number): Asset {
  return textureFrom(
    size,
    size * 2,
    (x, y) => {
      const u = x / size;
      const v = (y + 0.5) / (size * 2);
      const streak = fbm2(u * 16, v * 3, 4, 1201, 16) * 0.5 + 0.5;
      const fine = fbm2(u * 40, v * 9, 3, 1203, 40) * 0.5 + 0.5;
      const clumps = worley2(u * 12, v * 9, 1205, 12);
      const body = streak * 0.55 + fine * 0.3 + (1 - clumps.d) * 0.15;
      // White water spreads over the jet as it falls; the mouth is a smooth glassy tongue.
      // Round 32: aerated within the first metre (a smooth white tube read as plastic), torn
      // into ropes and clots with darker water between.
      const aerated = smoothstep(0.0, 0.18, v);
      const white = smoothstep(0.5 - 0.25 * aerated, 0.68 - 0.2 * aerated, body) * (0.45 + 0.55 * aerated);
      const c = [mix(0.1, 0.74, white), mix(0.13, 0.76, white), mix(0.13, 0.77, white)];
      // Coverage thins and tears toward the landing.
      const cover = mix(0.7 + 0.3 * body, 0.1 + 0.9 * smoothstep(0.35, 0.75, body), smoothstep(0.08, 0.7, v));
      // A steep ramp about one half: whole clots with soft torn margins, little partial area
      // (partial hashed coverage keeps a fine grain under TSR; docs/feedback.md).
      return [c[0] as number, c[1] as number, c[2] as number, smoothstep(0.45, 0.55, cover)];
    },
    { colorSpace: 'srgb' },
  ).unwrap();
}

/** Churned foam for the boil: dense at the middle, breaking into rafts toward the rim. */
export function boilTexture(size: number): Asset {
  return textureFrom(
    size,
    size,
    (x, y) => {
      const u = x / size - 0.5;
      const v = y / size - 0.5;
      const r = Math.hypot(u, v) * 2;
      const a = fbm2(u * 14, v * 14, 5, 1211) * 0.5 + 0.5;
      const cells = worley2(u * 30, v * 30, 1213);
      const cover = a * 0.6 + (1 - cells.d) * 0.4 - r * 0.55 + 0.32;
      const t = smoothstep(0.45, 0.8, cover);
      // Soft coverage: the material reads it stochastically, so the rafts fray into spray.
      return [mix(0.3, 0.76, t), mix(0.35, 0.78, t), mix(0.38, 0.8, t), smoothstep(0.44, 0.52, cover)];
    },
    { colorSpace: 'srgb' },
  ).unwrap();
}
