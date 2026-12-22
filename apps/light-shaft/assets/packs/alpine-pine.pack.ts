import { definePack } from '@forgeax/engine/pack/source';
import { ok } from '@forgeax/engine/types';
import { PACKAGE_IDS } from '../shared/asset-refs.ts';
import { pineModelHeight } from '../shared/alpine-field.ts';
import { add, cross, dot, lerp, mesh, mul, polar, sub, Surface, unit, type V } from '../shared/mesh.ts';
import { mulberry32, tau } from '../shared/prng.ts';
import { bark, Foliage, type Assets } from '../shared/surfaces.ts';

const id = PACKAGE_IDS.alpinePine;
function bough(out: Assets) {
  const canvas = new Foliage(),
    rand = mulberry32(65479);
  canvas.stroke(256, 6, 256, 506, 7.5, 0.056, 0.036, 0.016);
  for (let side = -1; side <= 1; side += 2)
    for (let i = 0; i < 28; i++) {
      const t = (i + rand() * 0.85) / 28,
        root = 36 + 440 * t;
      const length = (214 - 122 * t) * (0.58 + rand() * 0.44) * (1 - t ** 4.8);
      const dx = length * side,
        dy = Math.min(490 - root, length * (0.28 + rand() * 0.58));
      canvas.stroke(256, root, 256 + dx, root + dy, 6.4, 0.034, 0.044, 0.016);
      const count = Math.ceil(length / 2.0);
      for (let j = 0; j < count; j++) {
        const u = j / count,
          x = 256 + dx * u,
          y = root + dy * u;
        const a = Math.atan2(dy, dx) + (j % 2 ? 1 : -1) * (0.38 + rand() * 0.92);
        const span = (22 + rand() * 30) * (1 - 0.48 * u) * (1 - 0.5 * t),
          tone = 0.82 + rand() * 0.42;
        canvas.stroke(
          x,
          y,
          x + span * Math.cos(a),
          y + span * Math.sin(a),
          2.4 + rand() * 1.9,
          0.036 * tone,
          0.049 * tone,
          0.017 * tone,
        );
      }
    }
  canvas.publish(out, id, 'needles', { alphaCutoff: 0.40 });
}

function pine(variant: number) {
  const rand = mulberry32(4291 + variant),
    wood = new Surface(),
    needles = new Surface();
  const stem = (y: number): V => [0, y, 0];
  wood.tube([-1.2, 0, pineModelHeight].map(stem), [0.19, 0.18, 0.016], 10);

  // Fold the needle sprays down on either side of the twig, with a separate roll per spray.
  // Align vertex normals strictly with each wing's CCW triangle front-face hemisphere so
  // double-sided hardware backface normal flip never points shading normals away from V.
  function frond(point: (v: number) => V, a: number, length: number, roll: number) {
    const lateral = polar(a + tau / 4, Math.cos(roll), Math.sin(roll));
    const shade = 0.78 + 0.22 * rand();
    const posAt = (i: number, j: number): V => {
      const v = j / 3, edge = i - 1;
      const p = add(point(v), mul(lateral, edge * 0.44 * length));
      p[1] -= Math.abs(edge) * 0.14 * length;
      return p;
    };
    needles.grid(2, 3, (i, j) => {
      const v = j / 3, edge = i - 1;
      const p = posAt(i, j);
      const uDir = i === 0
        ? sub(posAt(1, j), posAt(0, j))
        : i === 2
          ? sub(posAt(2, j), posAt(1, j))
          : mul(sub(posAt(2, j), posAt(0, j)), 0.5);
      const vLo = Math.max(0, j - 1), vHi = Math.min(3, j + 1);
      const vDir = sub(posAt(i, vHi), posAt(i, vLo));
      const rawGeom = cross(uDir, vDir);
      const geomN = dot(rawGeom, rawGeom) > 1e-12 ? unit(rawGeom) : [0, 1, 0] as V;
      const crownHint = unit(polar(a + edge * 0.64, 1, 0.65));
      const alignedHint = dot(geomN, crownHint) >= 0 ? crownHint : mul(crownHint, -1);
      const n = unit(lerp(geomN, alignedHint, 0.28));
      const tipTone: V = [
        shade + v * 0.24,
        shade + v * 0.21,
        shade * 0.90 + v * 0.10,
      ];
      needles.vertex(
        p, n, lateral, polar(a, 1),
        i / 2, v, tipTone,
      );
    });
  }

  const tiers = [11, 12, 11][variant];
  const baseRadius = [4.65, 4.05, 4.35][variant];
  const crownBase = 2.6 + 0.45 * rand();
  for (let j = 0; j < tiers; j++) {
    const t = j / (tiers - 1),
      count = 4 + Math.floor(2.6 * rand() + 0.8 * t);
    const y = crownBase + (pineModelHeight - 0.42 - crownBase) * t * (1.28 - 0.28 * t);
    const radius = 0.45 + (baseRadius - 0.45) * (1 - t) ** 1.15;
    const rotation = rand() * tau;
    for (let i = 0; i < count; i++) {
      const a = rotation + (i * tau) / count + (rand() - 0.5) * 0.68;
      const root = stem(y + (rand() - 0.5) * (0.48 - 0.34 * t));
      const length = radius * (0.64 + 0.68 * rand());
      const droop = (0.14 + rand() * 0.18) * (1 - t) - 0.32 * t ** 4;
      const sweep = (rand() - 0.5) * 0.32;
      const point = (v: number) => add(root, polar(
        a + sweep * v, length * v, -length * v * (droop + 0.34 * (1 - v)),
      ));
      wood.tube(
        [point(0), point(0.45), point(0.92)],
        [0.015 * length, 0.008 * length, 0.002 * length],
        5,
      );
      frond(point, a, length, (rand() - 0.5) * 0.95);
      const twigs = 2 + Math.floor(3 * rand());
      for (let k = 0; k < twigs; k++) {
        const v = 0.20 + 0.66 * (k + rand()) / twigs;
        const start = point(v);
        const angle = a + sweep * v + (k % 2 ? 1 : -1) * (0.44 + 0.82 * rand());
        const span = length * (0.28 + 0.24 * rand()) * (1 - 0.50 * v);
        const pitch = 0.42 + 0.72 * rand();
        const twig = (u: number) => add(start, polar(
          angle, span * u * Math.cos(pitch), -span * u * Math.sin(pitch),
        ));
        frond(twig, angle, span, (rand() - 0.5) * 1.6);
      }
    }
  }
  for (let i = 0; i < 3; i++) {
    const a = i * tau / 3;
    frond(v => add(stem(pineModelHeight - 2.0 * (1 - v)), polar(a, 0.20 * (1 - v))),
      a, 1.45, 0.2);
  }
  return mesh(id, { bark: wood, needles });
}

export default definePack({
  schemaVersion: '2.0.0',
  packageId: id,
  name: 'Alpine / Ridge firs',
  build() {
    const out: Assets = {};
    bough(out);
    bark(out, id);
    ['a', 'b', 'c'].forEach((key, i) => (out['mesh/pine/' + key] = pine(i)));
    return ok(out);
  },
});
