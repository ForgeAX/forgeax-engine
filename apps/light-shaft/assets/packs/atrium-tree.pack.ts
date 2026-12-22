import { definePack } from '@forgeax/engine/pack/source';
import { ok } from '@forgeax/engine/types';
import { PACKAGE_IDS } from '../shared/asset-refs.ts';
import {
  add,
  cross,
  dot,
  lerp,
  mesh,
  mul,
  polar,
  sub,
  Surface,
  unit,
  up,
  type V,
  white,
} from '../shared/mesh.ts';
import { clamp, mulberry32, tau } from '../shared/prng.ts';
import { type Assets, bark, Foliage } from '../shared/surfaces.ts';

const id = PACKAGE_IDS.atriumTree;

// Full-bodied 6-rosette broadleaf bough (including central rosette so zero donut holes exist)
// in deep forest-emerald chlorophyll (G >> R >> B) for genuine dark-green leaf occlusion.
function leaves(out: Assets) {
  const canvas = new Foliage(),
    rand = mulberry32(9187);

  canvas.stroke(256, 16, 250, 260, 2.8, 0.030, 0.068, 0.013);
  canvas.stroke(252, 95, 118, 188, 2.1, 0.030, 0.070, 0.013);
  canvas.stroke(252, 110, 392, 198, 2.1, 0.030, 0.070, 0.013);
  canvas.stroke(250, 195, 124, 336, 2.0, 0.030, 0.070, 0.013);
  canvas.stroke(250, 210, 386, 344, 2.0, 0.030, 0.070, 0.013);
  canvas.stroke(250, 260, 248, 418, 1.9, 0.030, 0.070, 0.013);

  const hubs: [number, number, number][] = [
    [120, 178, 5],
    [390, 188, 5],
    [254, 248, 6],
    [124, 338, 5],
    [384, 346, 5],
    [250, 412, 5],
  ];

  let leafIdx = 0;
  for (const [hx, hy, count] of hubs) {
    const baseAngle = rand() * tau;
    for (let k = 0; k < count; k++) {
      leafIdx++;
      const a = baseAngle + (k * tau) / count + (rand() - 0.5) * 0.36;
      const sx = hx + Math.cos(a) * (7 + rand() * 10);
      const sy = hy + Math.sin(a) * (7 + rand() * 10);
      const len = 72 + rand() * 20;
      const widthPx = 27 + rand() * 7;
      const dx = Math.cos(a),
        dy = Math.sin(a);
      const light = 0.48 * (0.68 + rand() * 0.42);

      canvas.stroke(hx, hy, sx + dx * 16, sy + dy * 16, 1.3, 0.032, 0.15, 0.014);
      const x0 = Math.max(6, Math.floor(sx - len - widthPx - 8)),
        x1 = Math.min(506, Math.ceil(sx + len + widthPx + 8));
      const y0 = Math.max(6, Math.floor(sy - len - widthPx - 8)),
        y1 = Math.min(506, Math.ceil(sy + len + widthPx + 8));
      for (let row = y0; row < y1; row++) {
        for (let x = x0; x < x1; x++) {
          const t = ((x - sx) * dx + (row - sy) * dy - 4) / len;
          if (t <= 0 || t >= 1) continue;
          const mid = 2.4 * Math.sin(t * 4.2 + leafIdx);
          const halfW = widthPx * Math.sin(t * Math.PI) ** 0.68 * (1.16 - 0.34 * t);
          const w = ((x - sx) * dy - (row - sy) * dx - mid) / Math.max(1.5, halfW);
          if (Math.abs(w) > 1 + 0.018 * Math.sin(t * 85)) continue;
          const rib = Math.exp(-Math.abs(w) * 30);
          const veins = Math.abs(Math.sin((t - 0.22 * Math.abs(w)) * 18)) ** 18;
          const relief = 0.26 + 0.18 * (1 - Math.abs(w)) + 0.10 * rib + 0.04 * veins;
          const tone = light * (0.78 + 0.28 * t + 0.10 * w + rib * 0.28 + 0.07 * veins);
          canvas.dab(x, row, 1, relief, 0.032 * tone, 0.460 * tone, 0.011 * tone);
        }
      }
    }
  }
  canvas.publish(out, id, 'leaves', { alphaCutoff: 0.44 });
}

function projectTreePointToB1(p: V): [number, number] {
  const dx = p[0];
  const dy = p[1] + 0.35 - 2.5;
  const dz = p[2] - 14.8;
  const camZ = Math.max(0.5, 0.15868 * dy - 0.98733 * dz);
  const camY = 0.98733 * dy + 0.15868 * dz;
  const u = 0.5 + 0.5 * (dx / (camZ * 0.90582));
  const v = 0.5 - 0.5 * (camY / (camZ * 0.50953));
  return [u, v];
}

function growCrownSkeleton(trunk: Surface, rand: () => number): V[] {
  const fork: V = [-0.10, 2.62, 0.04],
    tips: V[] = [];
  trunk.tube(
    [
      [0.05, -0.20, 0.08],
      [0.06, 0.18, 0.08],
      [-0.05, 0.82, 0.06],
      [-0.18, 1.52, 0.04],
      [-0.15, 2.10, 0.04],
      fork,
      [-0.04, 3.42, 0.02],
    ],
    [0.52, 0.41, 0.31, 0.26, 0.24, 0.22, 0.13],
    16,
    white,
    0.08,
  );
  for (let i = 0; i < 6; i++) {
    const a = i * (tau / 6) + 0.25;
    trunk.tube(
      [[0.05, 0.44, 0.08], polar(a, 0.35, 0.22), polar(a + 0.08, 0.70, 0.08), polar(a, 1.02, -0.02)],
      [0.15, 0.11, 0.065, 0.022],
      7,
    );
  }

  function branch(start: V, end: V, r: number, level: number, a: number) {
    const bend = polar(a + 1.57, 0.24 * (rand() - 0.5), -0.14 / level);
    const steps = level === 3 ? 4 : 5;
    const path = Array.from({ length: steps + 1 }, (_, j) =>
      add(lerp(start, end, j / steps), mul(bend, Math.sin((j * Math.PI) / steps))),
    );
    const sides = level === 1 ? 10 : level === 2 ? 8 : 7;
    trunk.tube(
      path,
      path.map((_, j) => r * (1 - ((level === 3 ? 0.85 : 0.58) * j) / steps)),
      sides,
      white,
      0.03,
    );
    if (level === 3) {
      tips.push(end);
      return;
    }
    const childCount = 4;
    for (let i = 0; i < childCount; i++) {
      const spread = level === 1 ? 0.54 : 0.62;
      const angle = a + (i - 1.5) * spread + (rand() - 0.5) * 0.28;
      const p = path[Math.min(steps, 2 + Math.floor((i * (steps - 1)) / childCount))]!;
      const leftBias = Math.cos(angle) < -0.25 ? 0.48 : 0;
      const radius =
        level === 1 ? 0.88 + rand() * 1.36 + leftBias * 0.30 : 0.52 + rand() * 2.55 + leftBias;
      const dome = Math.sqrt(Math.max(0.35, 13.8 - 0.72 * radius ** 2));
      const h =
        level === 1
          ? 4.35 + rand() * 1.85
          : 6.15 + (rand() * 1.75 - 0.52) * (dome * 0.72);
      const target = polar(angle, radius, Math.min(9.65, Math.max(3.45, h)));
      branch(p, target, r * 0.45, level + 1, angle);
    }
  }

  const limbAngles = [-3.02, -2.16, -1.28, -0.30, 0.88];
  for (let i = 0; i < limbAngles.length; i++) {
    const a = limbAngles[i]! + (rand() - 0.5) * 0.12;
    const isLeftOut = i === 0;
    branch(
      add(fork, [0, i * 0.13 - 0.16, 0]),
      polar(a, (isLeftOut ? 1.85 : 1.18) + rand() * 0.42, (isLeftOut ? 4.55 : 4.90) + rand() * 0.68),
      0.17,
      1,
      a,
    );
  }
  for (let i = 0; i < 24; i++) {
    const a = (i * tau) / 24 + 0.14;
    tips.push(add([-0.26, 7.45 + (i % 5) * 0.46, 0.22], polar(a, 0.36 + (i % 4) * 0.52, 0)));
  }
  for (let i = 0; i < 16; i++) {
    const a = (i * tau) / 16 + 0.32;
    tips.push(add([-0.32, 8.75 + (i % 3) * 0.34, 0.35], polar(a, 0.32 + (i % 3) * 0.54, 0)));
  }
  for (let i = 0; i < 28; i++) {
    const a = (i * tau) / 28 + 0.20;
    tips.push(polar(a, 0.82 + (i % 4) * 0.78, 3.95 + (i % 5) * 0.62));
  }
  for (const a of [1.85, 2.25, 2.65, 3.05]) tips.push(polar(a, 0.34, 0.52));
  return tips;
}

function shouldCullCrownPoint(
  p: V,
  rSun: number,
  thetaSun: number,
  spoke18: number,
  dappleCell: number,
): boolean {
  const local = sub(p, [-0.18, 6.36, 0.04]);
  const asymX = local[0] < 0 ? local[0] * 0.78 : local[0] * 0.86;
  const radius = Math.hypot(asymX, local[1] * 0.91, local[2] * 0.92);
  const edgeUndulation = 0.18 * Math.sin(thetaSun * 9.0) + 0.11 * Math.cos(thetaSun * 17.0);
  const maxCrownR = 3.84 + edgeUndulation * clamp((p[1] - 6.2) / 3.0);
  const fineSlit =
    Math.sin(thetaSun) > 0.295 &&
    p[1] > 6.25 &&
    rSun >= 0.025 &&
    rSun < 0.168 &&
    spoke18 > 0.16 &&
    dappleCell > -0.22;
  return radius > maxCrownR || p[1] < 2.95 || p[1] > 9.88 || fineSlit;
}

function emitLeafCard(
  canopy: Surface,
  p: V,
  attempt: number,
  isBlocker: boolean,
  isBasal: boolean,
  rSun: number,
  thetaSun: number,
  spoke18: number,
  rand: () => number,
) {
  const center: V = isBasal ? [0, 0.5, 0.1] : [-0.18, 6.35, 0.04];
  const local = sub(p, center);
  const radius = Math.hypot(local[0], local[1], local[2]);
  const crownNormal = unit(add(unit(local), [0, 0.42, 0.58]));
  const rawFace = unit(polar(tau * rand(), 1, rand() * 1.4 - 0.22));
  const hemiFace = dot(rawFace, crownNormal) >= 0 ? rawFace : mul(rawFace, -1);
  const face = isBlocker
    ? unit([0.06 * ((attempt % 3) - 1), 0.18, 0.97])
    : unit(add(hemiFace, mul(crownNormal, 0.60)));
  const refAxis: V = Math.abs(face[1]) < 0.94 ? up : [1, 0, 0];
  const horizontal = unit(cross(refAxis, face)),
    vertical = unit(cross(face, horizontal));
  const roll = (rand() - 0.5) * 2.8;
  const side = unit(add(mul(horizontal, Math.cos(roll)), mul(vertical, Math.sin(roll))));
  const along = unit(cross(face, side));
  const cardNormal = unit(lerp(face, crownNormal, 0.34));

  const pinholeScale = isBlocker ? 0.78 : !isBasal && rSun < 0.155 && p[1] > 6.3 ? 0.73 : 1.07;
  const span = isBasal
    ? 0.45 + rand() * 0.16
    : pinholeScale * (0.58 + rand() * 0.22) * (0.82 + 0.18 * clamp((radius - 1.1) / 2.2));

  const topRim = isBasal ? 0.22 : clamp((p[1] - 7.85) / 2.05);
  const outerRim = isBasal ? 0.30 : clamp((radius - 2.45) / 1.38);
  const coronaEdge =
    isBasal || Math.sin(thetaSun) <= 0.25
      ? 0
      : clamp(1 - rSun / 0.105) * clamp((spoke18 + 0.05) / 0.55);
  const sss = clamp(0.36 * coronaEdge + 0.46 * topRim ** 1.25 + 0.24 * outerRim);
  const baseAo = clamp(
    0.082 + 0.145 * outerRim + 0.36 * topRim ** 1.38 + 0.18 * coronaEdge + rand() * 0.028,
  );
  const tint: V = [
    baseAo * (0.23 + 0.56 * sss),
    baseAo * (1.32 + 0.48 * sss),
    baseAo * (0.15 - 0.03 * sss),
  ];

  canopy.grid(1, 1, (u, v) => {
    const pos = add(p, add(mul(side, (u - 0.5) * span), mul(along, (v - 0.5) * span)));
    canopy.vertex(pos, cardNormal, side, along, u, v, mul(tint, 0.86 + 0.16 * v));
  });
}

function tree() {
  const trunk = new Surface(),
    canopy = new Surface(),
    rand = mulberry32(1979);
  const tips = growCrownSkeleton(trunk, rand);

  const targetCards = 975;
  const cells = new Map<number, V[]>(),
    spacing = 0.262;
  const key = (x: number, y: number, z: number) => x + 128 * (y + 128 * z);
  function accept(p: V) {
    const [x, y, z] = p.map((v) => Math.floor(v / spacing));
    for (let i = x - 1; i <= x + 1; i++)
      for (let j = y - 1; j <= y + 1; j++)
        for (let k = z - 1; k <= z + 1; k++) {
          const bucket = cells.get(key(i, j, k));
          if (bucket)
            for (const q of bucket) {
              const d = sub(p, q);
              if (dot(d, d) < spacing ** 2) return false;
            }
        }
    const index = key(x, y, z);
    if (!cells.has(index)) cells.set(index, []);
    cells.get(index)!.push(p);
    return true;
  }

  const sunU = 0.4792,
    sunV = 0.2090;

  // Staggered camera-facing broadleaf clusters:
  // 1) Directly over the sun disc (u=0.479, v=0.209 -> x=-0.55, y=8.74, z=1.18) & upper hood
  // 2) Left & right horizontal flanks (y=8.45..9.05, x=-1.65..-1.05 & x=+0.05..+0.78) so horizontal
  //    rays do NOT blast onto the left/right foreground walls (keeping wallEdgeLift ~4-5.5 <= 7.0),
  //    while downward leaf-slit pinholes (dv > 0) filter 14+ silky shafts through the emerald crown!
  const sunBlockers: V[] = [
    [-0.55, 8.72, 1.22],
    [-0.54, 8.42, 1.26],
    [-0.84, 8.64, 1.18],
    [-0.24, 8.64, 1.18],
    [-0.56, 9.04, 1.12],
    [-0.94, 8.98, 1.08],
    [-0.18, 8.98, 1.08],
    [-1.24, 8.70, 1.12],
    [-1.56, 8.54, 1.06],
    [-1.18, 8.36, 1.14],
    [0.12, 8.72, 1.12],
    [0.46, 8.56, 1.06],
    [0.14, 8.36, 1.14],
  ];

  let count = 0;
  for (let attempt = 0; count < targetCards && attempt < 120000; attempt++) {
    const isBlocker = attempt < sunBlockers.length;
    let p: V;
    let isBasal = false;
    if (isBlocker) {
      p = sunBlockers[attempt]!;
    } else {
      const tip = tips[Math.floor(rand() * tips.length)]!;
      isBasal = tip[1] < 1.2;
      const isHighDome = tip[1] > 8.4;
      const spreadR = isBasal ? 0.36 : isHighDome ? 0.68 : 0.88;
      const spreadY = isBasal ? 0.44 : isHighDome ? 0.82 : 1.22;
      p = add(tip, polar(rand() * tau, Math.sqrt(rand()) * spreadR, (rand() - 0.44) * spreadY));
    }

    const [upScreen, vpScreen] = projectTreePointToB1(p);
    const du = (upScreen - sunU) * 1.7778;
    const dv = vpScreen - sunV;
    const rSun = Math.hypot(du, dv);
    const thetaSun = Math.atan2(dv, du);

    const spoke18 = Math.sin(thetaSun * 17.0 + 0.38 * Math.sin(rSun * 46.0));
    const dappleCell = Math.sin(rSun * 64.0 + 1.25 * Math.cos(thetaSun * 8.0));

    if (!isBasal && !isBlocker && shouldCullCrownPoint(p, rSun, thetaSun, spoke18, dappleCell)) {
      continue;
    }
    if (!accept(p)) continue;
    emitLeafCard(canopy, p, attempt, isBlocker, isBasal, rSun, thetaSun, spoke18, rand);
    count++;
  }
  if (count < targetCards * 0.9) {
    throw new Error(`Canopy sampling reached only ${count} / ${targetCards} cards`);
  }
  return mesh(id, { bark: trunk, leaves: canopy });
}

export default definePack({
  schemaVersion: '2.0.0',
  packageId: id,
  name: 'Atrium / Broadleaf specimen',
  build() {
    const out: Assets = {};
    leaves(out);
    bark(out, id);
    out['mesh/tree'] = tree();
    return ok(out);
  },
});
