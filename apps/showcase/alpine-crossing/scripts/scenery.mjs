import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  abs,
  cos,
  fb,
  hypot,
  land,
  max,
  noise,
  PI,
  railY,
  railZ,
  randomSeries,
  roster,
  sin,
  smooth,
  triangleHeight,
} from './landscape.mjs';

let rnd = randomSeries(41522);
const range = (lo, hi) => lo + rnd() * (hi - lo);
const stone = 3,
  roof = 4,
  pine = 5,
  paint = 6,
  glass = 7,
  iron = 8,
  lamp = 9,
  wood = 10,
  ashlar = 11;
const directory = resolve(process.argv[2] ?? 'dist', 'data');
mkdirSync(directory, { recursive: true });
const sets = [],
  loc = {},
  counts = {};
const packed = (c) => [(c >> 16) / 255, ((c >> 8) & 255) / 255, (c & 255) / 255];
const tint = (rgb, v) => packed(rgb).map((c) => c * v);
function at(key, x = 0, y = 0, z = 0, yaw = 0, scale = 1, type = 0, shade = 1) {
  const s = sin(yaw),
    c = cos(yaw);
  loc[key] ??= [];
  loc[key].push(x, y, z, scale, c, s, type, shade);
}
function rawMesh(key) {
  const data = [],
    ix = [];
  const push = (p, n, t, col, m) => {
    const [r, g, b] = Array.isArray(col) ? col : packed(col);
    data.push(...p, ...n, ...t, r, g, b, m);
  };
  const face = (a, b, c, d, col, m = paint, repeat = 1) => {
    const [x, y, z] = b.map((v, i) => v - a[i]),
      [q, r, s] = c.map((v, i) => v - a[i]);
    const X = y * s - z * r,
      Y = z * q - x * s,
      Z = x * r - y * q,
      l = max(1e-5, hypot(X, Y, Z)),
      n = [X / l, Y / l, Z / l];
    const o = data.length / 12,
      w = hypot(x, y, z) / repeat,
      h = hypot(...(d ?? c).map((v, i) => v - a[i])) / repeat;
    push(a, n, [0, 0], col, m);
    push(b, n, [w, 0], col, m);
    push(c, n, [d ? w : 0, h], col, m);
    ix.push(o, o + 1, o + 2);
    if (d) {
      push(d, n, [0, h], col, m);
      ix.push(o, o + 2, o + 3);
    }
  };
  function block(x, y, z, w, h, d, c, m = paint, t = 1, angle = 0) {
    const f = (i, j, k) => [
      x + (i * w * cos(angle) - j * h * sin(angle)) * 0.5,
      y + (i * w * sin(angle) + j * h * cos(angle)) * 0.5,
      z + k * d * 0.5,
    ];
    const a = f(-1, -1, -1),
      b = f(1, -1, -1),
      e = f(-1, 1, -1),
      g = f(1, 1, -1),
      A = f(-1, -1, 1),
      B = f(1, -1, 1),
      E = f(-1, 1, 1),
      G = f(1, 1, 1);
    face(A, B, G, E, c, m, t);
    face(b, a, e, g, c, m, t);
    face(a, A, E, e, c, m, t);
    face(B, b, g, G, c, m, t);
    face(E, G, g, e, c, m, t);
    face(a, b, B, A, c, m, t);
  }
  const cone = (x, y, z, r, h, R, c, m, sides = 8) => {
    const pt = (i, top) => [
      x + cos((i * PI * 2) / sides) * (top ? R : r),
      y + (top ? h : 0),
      z + sin((i * PI * 2) / sides) * (top ? R : r),
    ];
    for (let i = 0; i < sides; i++) face(pt(i, 0), pt(i, 1), pt(i + 1, 1), pt(i + 1, 0), c, m);
  };
  function save() {
    saveSet(key, data, ix);
  }
  return { face, block, cone, save };
}
function saveSet(key, data, ix) {
  const v = new Float32Array(data),
    i = new Uint32Array(ix);
  writeFileSync(
    `${directory}/${key}.bin`,
    Buffer.concat([Buffer.from(v.buffer), Buffer.from(i.buffer)]),
  );
  sets.push({ key, vertices: v.length / 12, indices: i.length });
  counts[key] = ix.length / 3;
}
function buildViaductMasonry(stoneBase, cream) {
  const { block: b, face: f, save } = rawMesh('masonry');
  // Each span is local. Neighbouring tapering piers meet under the parapet.
  for (let i = 0; i < 42; i++) {
    const a = (PI * i) / 42,
      c = (PI * (i + 1)) / 42;
    const s = (t) => [12.65 * cos(t), 12.65 * sin(t)];
    const [x, y] = s(a),
      [xx, yy] = s(c);
    for (const side of [-1, 1]) {
      const z = 3.52 * side;
      const limit = 15 - 2.35;
      const X0 = limit * cos(a),
        X1 = limit * cos(c);
      f([xx, yy, z], [x, y, z], [X0, 15.35, z], [X1, 15.35, z], stoneBase, stone, 4.9);
    }
  }
  for (const side of [-1, 1]) {
    const z = 3.52 * side;
    for (const x of [-1, 1]) {
      f(
        [x * 12.65, 0, z],
        [15 * x, 0, z],
        [15 * x, 15.35, z],
        [12.65 * x, 15.35, z],
        stoneBase,
        stone,
        4.9,
      );
    }
  }
  buildViaductArchVoussoirs(f, cream);
  buildViaductDeckAndParapet(b, stoneBase, cream);
  save();
}

function buildViaductArchVoussoirs(f, cream) {
  for (let i = 0; i < 35; i++) {
    const a = (PI * (i + 0.5)) / 35,
      d = PI / 70 - 0.001;
    const innerR = 12.51;
    const outerR = i === 17 ? 14.75 : 14.22;
    const baseHex = i === 17 ? 0xfff0d5 : cream;
    for (const side of [-1, 1]) {
      const p = (r, t, z) => [r * cos(t), r * sin(t), side * z];
      const col = tint(baseHex, range(0.78, 1));
      const A = p(innerR, a + d, 3.8),
        B = p(innerR, a - d, 3.8),
        C = p(outerR, a - d, 3.8),
        E = p(outerR, a + d, 3.8);
      f(A, B, C, E, col, ashlar, 3.8);
      f(B, A, p(innerR, a + d, 3.34), p(innerR, a - d, 3.34), col, ashlar, 3.8);
      f(E, C, p(14.19, a - d, 3.4), p(14.19, a + d, 3.4), col, ashlar, 3.8);
    }
  }
}

function buildViaductDeckAndParapet(b, stoneBase, cream) {
  b(0, 15.33, 0, 30.4, 1.18, 7.1, 0xb7a18d, stone, 4.2);
  b(0, 15.9, 0, 30.45, 0.55, 7.7, 0x998371, ashlar);
  b(0, 16.24, 0, 30.45, 0.36, 8.1, cream, ashlar, 3);
  b(0, 16.53, 0, 30.45, 0.24, 7.67, 0x574e46, wood);
  for (const k of [-1, 1]) {
    for (let i = 0; i < 21; i++) b((i - 10) * 1.44, 15.4, k * 3.61, 0.43, 0.8, 0.54, cream, ashlar);
    b(0, 16.99, k * 3.62, 30.45, 0.74, 0.52, stoneBase, stone, 3.5);
    b(0, 17.39, k * 3.62, 30.45, 0.15, 0.74, cream, ashlar, 3);
    b(0, 16.83, k * 0.91, 30.6, 0.19, 0.14, 0x747577, iron);
    b(0, 17.77, k * 3.65, 30.47, 0.07, 0.07, 0x533c29, iron);
    for (let i = 0; i < 10; i++) b((i - 4.5) * 3, 17.58, k * 3.65, 0.06, 0.5, 0.06, 0x463c32, iron);
  }
  for (let i = 0; i < 40; i++) b((i - 19.5) * 0.75, 16.68, 0, 0.28, 0.14, 2.87, 0x513429, wood);
}

function buildViaductPierShaftFaces(p, stoneBase) {
  const q = (a, y, x, z) => [x * cos(a) - z * sin(a), y, x * sin(a) + z * cos(a)];
  const dims = [
    [-3.65, 3.65, 5, -2.48, 2.48, 3.6],
    [-5, 5, 3.65, -3.6, 3.6, 2.48],
  ];
  for (let k = 0; k < 4; k++) {
    const a = (PI * k) / 2;
    const [x0, x1, zBase, tx0, tx1, tzTop] = dims[k % 2];
    p.face(
      q(a, -36, x0, zBase),
      q(a, -36, x1, zBase),
      q(a, 0.25, tx1, tzTop),
      q(a, 0.25, tx0, tzTop),
      stoneBase,
      stone,
      4.5,
    );
  }
}

function buildViaductPier(stoneBase, cream) {
  const p = rawMesh('pier');
  buildViaductPierShaftFaces(p, stoneBase);
  for (const [y, w, h, d] of [
    [-0.6, 5.6, 1.1, 7.9],
    [0.12, 5.9, 0.41, 8.2],
    [-28, 7.4, 2.2, 10.6],
    [-30, 7.9, 2.7, 10.9],
    [-26.8, 7.8, 0.46, 10.96],
  ]) {
    p.block(0, y, 0, w, h, d, y === -0.6 ? stoneBase : cream, ashlar, 2);
  }
  for (const k of [-1, 1]) {
    for (let i = 0; i < 20; i++) {
      const y = -1.92 - i * 1.27;
      for (const j of [-1, 1])
        p.block(
          j * (2.13 - 0.036 * y),
          y,
          k * (3.5 - 0.04 * y),
          0.72,
          1.23,
          0.39,
          tint(cream, range(0.74, 0.91)),
          ashlar,
          2.9,
        );
    }
  }
  buildViaductPierPilasterAndMast(p, stoneBase, cream);
  p.save();
}

function buildViaductPierPilasterAndMast(p, stoneBase, cream) {
  // A raised pilaster covers the expansion joint even on the curved outer edge.
  p.block(0, 7.85, 0, 3.56, 15.4, 7.42, stoneBase, stone, 4.8);
  for (const side of [-1, 1]) {
    p.block(0, 8, side * 3.79, 1.87, 15.1, 0.68, 0xe0c09e, stone, 3.4);
    p.block(0, 15.36, side * 3.8, 2.55, 0.78, 0.87, cream, ashlar, 2.1);
    for (let j = 0; j < 9; j++)
      p.block(
        0,
        1.1 + j * 1.61,
        side * 4.13,
        1.98,
        1.52,
        0.18,
        tint(cream, j % 2 === 0 ? 0.85 : 0.93),
        ashlar,
        2.6,
      );
  }
  p.block(0, 16.09, 0, 2.96, 0.51, 8.86, cream, ashlar);
  p.block(0, 16.55, 0, 2.93, 0.52, 8.53, stoneBase, ashlar);
  for (const s of [-1, 1]) {
    p.block(0, 17.03, s * 3.788, 1.37, 1, 0.93, stoneBase, ashlar);
    p.block(0, 17.57, s * 3.788, 1.52, 0.18, 1.11, cream, ashlar);
  }
  p.block(0, 20.28, -2.98, 0.205, 7.53, 0.22, 0x474338, iron);
  p.block(0, 23.83, -1.37, 0.15, 0.15, 4.21, 0x524f4a, iron);
  p.block(0, 23.17, -0.072, 0.098, 1.3, 0.098, 0x2f3537, iron);
}

function buildViaductPortal() {
  const portal = rawMesh('portal');
  const lining = 0xddc199;
  portal.block(0, 2.1, -1.1, 15.32, 17, 3.4, 0xcab899, stone, 4.1);
  portal.block(0, 11.1, -1.1, 16.27, 1.19, 4.37, 0xd0bd9d, ashlar);
  portal.block(0, 12.15, -1.42, 16.93, 0.93, 5.13, 0x857a65, ashlar);
  for (const k of [-1, 1]) {
    portal.block(k * 6.85, 1.58, 0.9, 1.54, 19.33, 2.64, lining, ashlar, 3.6);
    portal.block(k * 6.85, 11.58, 0.86, 2.11, 0.92, 3.19, 0xb69c7c, stone, 3.1);
    portal.block(k * 4.29, 1.54, 1.11, 1.23, 4.39, 1.44, lining, ashlar);
  }
  portal.block(0, 1.57, 1.025, 7.42, 3.98, 0.28, 0x080706);
  for (let i = 0; i < 21; i++) {
    const a = (i * PI) / 21,
      b = ((i + 1) * PI) / 21;
    const step = (r, t, z) => [cos(t) * r, sin(t) * r + 3.47, z];
    portal.face(
      step(3.77, b, 1.64),
      step(3.77, a, 1.64),
      step(4.924, a, 1.64),
      step(4.924, b, 1.64),
      tint(lining, 1 - 0.14 * (i % 2)),
      ashlar,
      2.8,
    );
    portal.face(
      step(3.77, b, 1.64),
      step(3.77, a, 1.64),
      step(3.77, a, 0.4),
      step(3.77, b, 0.4),
      0x504338,
      ashlar,
    );
    portal.face([0, 3.47, 1.136], step(3.85, a, 1.136), step(3.85, b, 1.136), undefined, 0x080708);
  }
  portal.save();
}

function viaduct() {
  const stoneBase = 0xe6c7a1,
    cream = 0xffe5bf;
  buildViaductMasonry(stoneBase, cream);
  buildViaductPier(stoneBase, cream);
  buildViaductPortal();
  for (const x of [-144, 158])
    at('portal', x, 47, railZ(x), Math.atan(-0.0026 * x) + Math.sign(x) * PI * 0.5);
  for (let i = -7; i <= 7; i++) {
    const x = 30 * i;
    const a = Math.atan(-0.0026 * x);
    at('masonry', x, railY - 16.93, railZ(x) - 0.2925, a);
    at('arch', x, railY - 16.93, railZ(x) - 0.2925, a, 1, 3);
  }
  for (let i = -7; i <= 8; i++) {
    const x = 30 * i - 15;
    at('pier', x, railY - 16.93, railZ(x), Math.atan(-0.0026 * x));
  }
}

function buildCarriageWindowRow(b, sign, engine, coal) {
  for (let j = 0; j < 10; j++) {
    const x = (j - 4.5) * 1.63;
    const louvre = engine && j > 1 && j < 8;
    const paneCol = louvre ? 0x802827 : j % 4 === 0 ? 0xb8814c : 0x213847;
    const paneMat = louvre ? paint : glass;
    b(x, 2.24, 1.558 * sign, 1.49, 1.16, 0.046, coal, iron);
    b(x, 2.28, 1.59 * sign, 1.36, 1.01, 0.039, paneCol, paneMat);
    if (!engine) {
      b(x, 2.59, 1.614 * sign, 1.328, 0.175, 0.014, 0x7393a7, glass);
      b(x - 0.56, 2.27, 1.613 * sign, 0.096, 0.91, 0.015, 0x977045);
      b(x + 0.566, 2.27, 1.613 * sign, 0.095, 0.91, 0.015, 0x977045);
      b(x, 1.835, 1.618 * sign, 1.39, 0.044, 0.023, 0x0f1922);
    }
    b(x, 2.42, 1.612 * sign, 1.43, 0.044, 0.027, 0x677989, iron);
    if (louvre) {
      for (let k = 0; k < 6; k++)
        b(x, 1.88 + 0.136 * k, 1.621 * sign, 1.26, 0.062, 0.021, coal, iron);
    }
  }
}

function buildCarriageSideEavesAndSteps(b, f, sign, engine, red, coal) {
  for (const d of [-1, 1]) {
    b(d * 6, 0.57, sign * 1.04, 3.92, 0.74, 0.48, coal, iron);
    b(d * 8.45, 1.76, sign * 1.558, 0.5, 2.0, 0.045, 0xb62221);
    b(d * 8.48, 2.22, sign * 1.609, 0.34, 0.78, 0.019, coal, glass);
  }
  b(sign * 8.85, 1.98, 0, 0.2, 1.82, 2.73, engine ? red : coal);
  b(sign * 9.13, 1.52, 0, 0.44, 2, 1.72, coal);
  // Recess the roof behind rolled metal eaves. Bevels catch light in the tracking shot.
  const shape = [
    [1.57, 2.9],
    [1.56, 3.04],
    [1.46, 3.21],
    [1.27, 3.34],
    [0.92, 3.41],
  ];
  for (let j = 1; j < shape.length; j++) {
    const pt = (x, k) => [x, shape[k][1], shape[k][0] * sign];
    f(
      pt(-8.875, j - 1),
      pt(8.875, j - 1),
      pt(8.875, j),
      pt(-8.875, j),
      j === 1 ? 0x3a3637 : 0x667384,
      iron,
    );
  }
  b(0, 3.48, sign * 0.82, 16.3, 0.067, 0.072, 0x425057, iron);
  for (let k = -4; k <= 4; k++) {
    b(1.87 * k, 3.475, sign * 0.49, 0.043, 0.062, 0.98, 0x4a5257, iron);
  }
  for (const k of [-1, 1]) {
    b(k * 8.55, 1.52, sign * 1.614, 0.048, 1.05, 0.052, 0xdbcec4, iron);
    for (let i = 0; i < 3; i++)
      b(k * 8.29, 0.49 + i * 0.16, sign * 1.36, 0.76, 0.075, 0.33, 0x626872, iron);
  }
  b(0, 1.095, sign * 1.552, 17.5, 0.14, 0.042, 0x90171a);
}

function buildLocomotiveCabEnd(b, f, sign, red, ivory, coal) {
  b(sign * 9.22, 1.67, 0, 0.7, 1.42, 3.05, red);
  b(sign * 9.015, 2.44, 0, 0.65, 1.04, 2.925, red);
  const mask = (y, z, offset = 0) => [sign * (9.675 - (y - 2.02) * 0.22 + offset), y, z];
  const strip = (y0, y1, z0, z1, offset, color, kind) =>
    f(
      mask(y0, z0, offset),
      mask(y0, z1, offset),
      mask(y1, z1, offset),
      mask(y1, z0, offset),
      color,
      kind,
    );
  strip(2.01, 3.07, -1.49, 1.49, 0, 0x201e22, iron);
  strip(2.82, 3.064, -1.48, 1.48, 0.024, red, paint);
  for (const side of [-1, 1]) {
    const edge = side * 1.49;
    f(
      [sign * 9.23, 2.01, edge],
      mask(2.01, edge),
      mask(3.07, edge),
      [sign * 9.23, 3.07, edge],
      red,
    );
    strip(2.135, 2.865, side * 0.054, side * 1.334, 0.019, 0x22415d, glass);
    strip(2.82, 2.855, side * 0.074, side * 1.33, 0.024, 0x939c9d, iron);
    f(
      mask(2.15, side * 0.28, 0.04),
      mask(2.15, side * 0.339, 0.04),
      mask(2.62, side * 1.02, 0.04),
      mask(2.62, side * 0.97, 0.04),
      coal,
      iron,
    );
    b(sign * 9.615, 1.49, side * 0.97, 0.14, 0.37, 0.55, 0x221928, iron);
    b(sign * 9.77, 0.88, side * 0.993, 0.35, 0.262, 0.52, 0x1a1c23, iron);
    b(sign * 9.36, 0.62, side * 1.03, 0.36, 0.26, 0.9, 0x632328, iron);
  }
  b(sign * 9.565, 3.015, 0, 0.33, 0.245, 0.51, coal, iron);
  b(sign * 9.747, 3.033, 0, 0.05, 0.126, 0.262, ivory, lamp);
  b(sign * 9.705, 1.43, 0, 0.153, 0.37, 0.29, 0xe8dfca, iron);
  b(sign * 9.805, 0.846, 0, 0.64, 0.36, 0.304, 0x25222b, iron);
  b(sign * 9.705, 1.866, 0, 0.105, 0.096, 2.954, ivory);
  b(sign * 9.619, 1.04, 0, 0.155, 0.38, 2.986, 0x1d2529, iron);
  b(sign * 9.22, 2.08, 0, 0.904, 0.12, 3.037, red);
  b(sign * 9.212, 3.138, 0, 0.495, 0.2, 2.94, 0x4b5359, iron);
  b(sign * 9.71, 1.49, sign * 0.97, 0.08, 0.2, 0.3, 0xffd8ac, lamp);
  b(sign * 9.71, 1.49, -sign * 0.97, 0.08, 0.2, 0.3, 0xffd8ac, lamp);
}

function buildCarriageRoofGear(b, engine, coal) {
  b(0, 3.1, 0, 17.9, 0.44, 2.68, 0x657280, iron);
  b(0, 3.38, 0, 16.3, 0.16, 2.29, 0x919698, iron);
  for (const k of [-1, 1]) {
    b(k * 4.7, 3.58, 0, 2.04, 0.27, 1.7, coal, iron);
    if (!engine) continue;
    for (const s of [-1, 1]) {
      b(k * 4.7, 4.12, s * 0.43, 1.74, 0.093, 0.09, 0x302623, iron, -1, k * 0.53);
      b(k * 4.71, 4.95, s * 0.43, 1.76, 0.088, 0.093, 0x302623, iron, -1, -k * 0.53);
    }
    b(k * 1.46, 3.562, 0, 2.21, 0.26, 1.78, 0x3a4244, iron);
    for (let i = 0; i < 10; i++)
      b(k * (0.49 + i * 0.21), 3.716, 0, 0.13, 0.098, 1.71, 0x636b70, iron);
    b(k * 4.66, 3.91, 0, 1.35, 0.179, 0.978, 0x403231, iron);
    b(k * 4, 5.43, 0, 0.11, 0.084, 2.15, coal, iron);
  }
}

function carriage(engine) {
  const { block: b, face: f, save } = rawMesh(engine ? 'locomotive' : 'coach');
  const red = 0xc21c20,
    ivory = 0xffefd3,
    coal = 0x282631;
  b(0, 1.1, 0, 17.6, 1.1, 3.06, red);
  b(0, 1.96, 0, 17.53, 1.86, 3.08, red);
  b(0, 0.85, 0, 17.95, 0.23, 3.12, coal, iron);
  b(0, 0.46, 0, 11.8, 0.62, 2.4, 0x33303a, iron);
  for (const sign of [-1, 1]) {
    b(0, 1.01, sign * 1.56, 17.62, 0.05, 0.046, 0xffd48e);
    b(0, 1.6, sign * 1.55, 17.67, 0.13, 0.035, ivory);
    b(0, 2.86, sign * 1.55, 17.67, 0.12, 0.035, 0xffc041);
    buildCarriageWindowRow(b, sign, engine, coal);
    buildCarriageSideEavesAndSteps(b, f, sign, engine, red, coal);
    if (engine) buildLocomotiveCabEnd(b, f, sign, red, ivory, coal);
  }
  buildCarriageRoofGear(b, engine, coal);
  save();
}
// One continuous conductor and messenger across all spans. Sample the
// same section at each pier, including the slight bend of the track.
function overhead() {
  const { face, save } = rawMesh('catenary');
  const conductor = 52.62;
  const messenger = (t) => conductor + 0.48 + 2.84 * (t - 0.5) ** 2;
  const node = (x, height) => [x, height, railZ(x) - 0.072];
  function segment(a, b, radius, vertical = false) {
    const point = (p, j) => {
      const u = (j * PI) / 3,
        m = radius * cos(u);
      return [p[0] + (vertical ? m : 0), p[1] + (vertical ? 0 : m), p[2] + radius * sin(u)];
    };
    for (let j = 0; j < 6; j++)
      face(point(a, j), point(b, j), point(b, j + 1), point(a, j + 1), 0x3c3932, iron);
  }
  for (let i = -7; i <= 7; i++)
    for (let j = 0; j < 12; j++) {
      const left = 30 * i - 15 + j * 2.5,
        right = left + 2.5;
      const h = messenger(j / 12);
      segment(node(left, conductor), node(right, conductor), 0.061);
      segment(node(left, h), node(right, messenger((j + 1) / 12)), 0.047);
      if (j % 2 === 0) segment(node(left, conductor), node(left, h), 0.03, true);
    }
  save();
  at('catenary');
}
viaduct();
overhead();
carriage(false);
carriage(true);
function chalet(n, church = false) {
  const key = church ? 'church' : `house${n}`;
  const { block: b, face: f, cone, save } = rawMesh(key);
  const w = church ? 10 : range(6.6, 9.2),
    h = church ? 8 : range(4.8, 7),
    d = church ? 20 : range(6, 8);
  const light = [0xffefd2, 0xefc582, 0xf9efdf, 0xf8dbbe, 0xeec299][n % 5];
  const roofColor = church ? 0x48515b : [0x8f4930, 0xb75232, 0x584b43, 0xc06435, 0x654b39][n % 5];
  b(0, -2.6, 0, w + 0.12, 6, d + 0.1, 0xad9074, stone, 3.5);
  b(0, h / 2, 0, w, h, d, light);
  for (const sign of [-1, 1]) {
    const z = d * 0.501 * sign;
    f([-w * 0.5, h, z], [w * 0.5, h, z], [0, h + w * 0.334, z], undefined, light);
    b(
      sign * w * 0.268,
      h + w * 0.164,
      0,
      w * 0.668,
      0.34,
      d + 1.5,
      roofColor,
      roof,
      1,
      -sign * 0.597,
    );
    for (const y of [1.72, h - 0.99]) {
      if (y > h - 0.8) continue;
      for (let i = -1; i < 2; i++) {
        b(i * (w * 0.305), y, z, 0.94, 1.53, 0.15, 0x423733, wood);
        b(
          i * (w * 0.305),
          y,
          z + sign * 0.082,
          0.64,
          1.15,
          0.14,
          rnd() < 0.14 ? 0xfcd098 : 0x29282b,
          glass,
        );
      }
      const count = church ? 6 : 3;
      for (let i = 0; i < count; i++)
        b(
          w * sign * 0.5,
          y,
          (i + 0.5 - count / 2) * (d / count),
          0.15,
          church ? 2 : 1.37,
          1.02,
          0x313334,
          glass,
        );
    }
    if (!church) b(0, h - 2, z, w + 0.46, 0.34, 0.98, 0x594130, wood);
  }
  if (church) {
    b(3, 7, 6, 5.1, 20, 5.1, light);
    b(3, 16.82, 6, 5.68, 0.56, 5.68, 0x85715a);
    for (const k of [-1, 1]) {
      b(3 + k * 2.55, 14.1, 6, 0.12, 3.18, 1.39, 0x362c24);
      b(3, 14.1, 6 + k * 2.55, 1.39, 3.18, 0.12, 0x362c24);
    }
    cone(3, 17, 6, 4.3, 2.2, 2.5, 0x3a5a59, iron, 8);
    cone(3, 19.2, 6, 2.5, 10, 0.11, 0x435459, iron, 8);
    b(3, 30, 6, 0.16, 2, 0.16, 0xeeae47, iron);
    b(3, 30.29, 6, 1.27, 0.15, 0.16, 0xeeae47, iron);
  } else b(-w * 0.28, h + 1.36, 1.5, 0.75, 2.67, 0.72, 0xa26c52);
  save();
}
for (let i = 0; i < 5; i++) chalet(i);
chalet(2, true);
const town = [];
for (let i = 0; i < 11; i++)
  for (let j = 0; j < 9; j++) {
    const x = 54 + 13 * i + range(-4, 4),
      z = -252 + 15 * j + range(-3, 3),
      h = land(x, z);
    if (
      h < 2 ||
      h > 47 ||
      hypot(x - 86, z + 191) < 20 ||
      (x > 45 && x < 126 && z > -209 && z < -123) ||
      (x > 94 && x < 185 && z > -245 && z < -179) ||
      (x > 66 && x < 95 && z > -234 && z < -201) ||
      town.some(([a,b]) => hypot(x-a,z-b) < 13) ||
      rnd() < 0.24
    )
      continue;
    at(`house${Math.floor(5 * rnd())}`, x, h - 0.57, z, range(-0.56, 0.58), range(0.81, 1.38));
    town.push([x, z]);
  }
const siteY = triangleHeight(81, -215);
at('church', 81, siteY - 0.6, -215, -0.2, 1.15);
town.push([81, -215]);
// Each whorl has a continuous core with an uneven skirt. The next one
// overlaps it so distant crowns do not turn into separated branch cards.
function fir(name, levels, sides, seed) {
  const local = randomSeries(seed);
  const vertices = [],
    indices = [];
  const point = (x, y, z, nx, ny, nz, u, v, rgb, kind) => {
    const length = hypot(nx, ny, nz);
    vertices.push(x, y, z, nx / length, ny / length, nz / length, u, v, ...rgb, kind);
    return vertices.length / 12 - 1;
  };
  function skirt(angle, y, h, r, colour, kind, n) {
    const top = point(0, y + h, 0, 0, 1, 0, 0.5, 1, tint(colour, 1.24), kind);
    const start = top + 1;
    for (let i = 0; i < n; i++) {
      const phi = angle + (i * 2 * PI) / n,
        foliage = kind === pine;
      const extent = r * (foliage ? 0.82 + 0.2 * local() + (i % 2) * 0.15 : 1);
      const drop = foliage ? (0.3 + 0.3 * local()) * (i % 2) : 0;
      const shade = foliage ? 0.78 + local() * 0.22 : 0.85;
      point(
        cos(phi) * extent,
        y - drop,
        sin(phi) * extent,
        cos(phi),
        r / h,
        sin(phi),
        i / n,
        0,
        tint(colour, shade),
        kind,
      );
      indices.push(start + i, top, start + ((i + 1) % n));
    }
  }
  skirt(0.32, -1.8, 10, 0.23, 0x543928, wood, 6);
  for (let j = 0; j < levels; j++) {
    const t = j / (levels - 1),
      base = 1.26 + 7.48 * t;
    const top = Math.min(10.72, base + 2.45 + 5 / levels);
    const extent = 2.04 * (1 - 0.75 * t) * (j === 0 ? 0.83 : 1);
    const tone = [0x112d21, 0x17391f, 0x213b20, 0x243f24, 0x344d29, 0x415f2d][Math.round(t * 5)];
    skirt(j * 2.28 + local() * 0.43, base, top - base, extent, tone, pine, sides);
  }
  saveSet(name, vertices, indices);
}
fir('spruce', 9, 16, 391);
fir('woodland', 6, 12, 392);
fir('ridge', 5, 8, 393);
// Keep tree and boulder placement deterministic across prototype edits.
rnd = randomSeries(3152600327);
let trees = 0;
for (let i = 0; i < 71600; i++) {
  const a = rnd() * PI * 2,
    d = 10 + powrnd() * 910,
    x = cos(a) * d,
    z = sin(a) * d * 0.87 - 74;
  if (z > 245 || (Math.abs(x) < 116 && z > -55) || (abs(z - railZ(x)) < 7 && abs(x) < 240))
    continue;
  const y = land(x, z);
  if (
    y < 0.25 ||
    y > 218 ||
    abs(land(x + 2, z) - y) > 2.6 ||
    abs(land(x, z + 2) - y) > 2.6 ||
    town.some(([a, b]) => hypot(x - a, z - b) < 7)
  )
    continue;
  if (fb(x * 0.015, z * 0.012, 4) + 0.12 + noise(x * 0.13, z * 0.13) * 0.3 < 0.05 || rnd() > 0.73)
    continue;
  const l = range(0.42, 1.51) * (1 - 0.35 * smooth(120, 220, y));
  if (d < 65 && z > 0) continue;
  const key = d < 240 ? 'spruce' : d < 474 ? 'woodland' : 'ridge';
  // Reserve the two built blocks and their approach, including crown radii.
  if (x > 45 && x < 129 && z > -212 && z < -120) continue;
  if (x > 94 && x < 186 && z > -244 && z < -176) continue;
  at(key, x, triangleHeight(x, z) - 0.24, z, rnd() * 6.28, l, 0, range(0.69, 1.31));
  trees++;
}
function powrnd() {
  return rnd() ** 0.86;
}
const rocks = [];
function boulder(x, z, s, kind, y = land(x, z)) {
  const t = kind ?? Math.floor(rnd() * 4);
  at(`rock_${t}`, x, y - s * range(0.31, 0.77), z, rnd() * 6.28, s, 2, range(0.79, 1.11));
  rocks.push([x, y, z, s]);
}
for (let i = 0; i < 377; i++) {
  let x, z, s;
  if (i < 114) {
    x = (i % 2 ? 1 : -1) * range(135, 212);
    z = range(-52, 52);
    s = range(4, 20);
    if (abs(z - railZ(x)) < s * 1.8 && abs(x) < 193) continue;
  } else {
    z = range(-450, 270);
    x = (i % 2 ? 1 : -1) * range(93, 388);
    s = range(5, 29);
  }
  const y = land(x, z);
  if (
    y < -s * 0.53 ||
    hypot(x - 103, z + 186) < 118 ||
    (abs(z - railZ(x)) < s * 1.27 && abs(x) < 230)
  )
    continue;
  boulder(x, z, s);
}
for (let i = 0; i < 136; i++) {
  const z = range(-336, 112),
    x = range(-183, 177),
    h = land(x, z);
  if (abs(h) > 7 || abs(z) < 17) continue;
  boulder(x, z, range(1.6, 6.8), i % 4);
}
for (const key of roster) if (key.startsWith('land')) at(key, 0, 0, 0, 0, 1, 1);
writeFileSync(
  `${directory}/scenery.json`,
  JSON.stringify({ sets, loc, trees, rocks: rocks.length, houses: town.length }),
);
console.log(counts, { trees, rocks: rocks.length, houses: town.length, siteY });
