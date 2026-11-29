import { computeTangentVec4, createMeshBuilder } from '@forgeax/engine-geometry';

type Point = [number, number, number];

// A lanceolate, serrated leaf with a raised midrib, or a hanging cloth swatch.
function point(leaf: boolean, u: number, v: number): Point {
  const s = 2 * u - 1;
  if (leaf) {
    const width = 0.014 + 0.78 * Math.sin(Math.PI * v) ** 0.84;
    const tooth = 1 - 0.05 * ((v * 23) % 1);
    return [
      s * width * tooth + 0.16 * (v - 0.5),
      (v - 0.5) * 2.65,
      0.21 * (1 - Math.abs(s)) * Math.sin(Math.PI * v) + 0.12 * Math.sin(4.8 * v),
    ];
  }
  const fold = 2.3 * Math.PI * s + 1.25 * v + 0.65 * Math.sin(2.8 * v + s) + 0.5 * s * v;
  return [
    1.3 * s,
    (v - 0.5) * 2.1 + 0.1 * Math.cos(fold) * (1 - v),
    0.27 * Math.sin(fold) * (1 - 0.38 * v) + 0.12 * s * s + 0.12 * Math.cos(2.7 * v + s),
  ];
}

export function studioSpecimen(leaf: boolean) {
  return studioGrid((u, v) => point(leaf, u, v));
}

export function studioGrid(pointAt: (u: number, v: number) => Point) {
  const cols = 96,
    rows = 120;
  const position: number[] = [],
    normal: number[] = [],
    uv: number[] = [],
    indices: number[] = [];
  for (let y = 0; y <= rows; y++) {
    for (let x = 0; x <= cols; x++) {
      const u = x / cols,
        v = y / rows;
      const center = pointAt(u, v);
      const du = pointAt(u + 0.0001, v);
      const dv = pointAt(u, v < 1 ? v + 0.0001 : v - 0.0001);
      const sign = v < 1 ? 1 : -1;
      const ax = du[0] - center[0],
        ay = du[1] - center[1],
        az = du[2] - center[2];
      const bx = sign * (dv[0] - center[0]),
        by = sign * (dv[1] - center[1]),
        bz = sign * (dv[2] - center[2]);
      const nx = ay * bz - az * by,
        ny = az * bx - ax * bz,
        nz = ax * by - ay * bx;
      const len = Math.hypot(nx, ny, nz);
      position.push(...center);
      normal.push(nx / len, ny / len, nz / len);
      uv.push(u, v);
      if (x < cols && y < rows) {
        const i = y * (cols + 1) + x;
        indices.push(i, i + 1, i + cols + 1, i + 1, i + cols + 2, i + cols + 1);
      }
    }
  }
  const p = new Float32Array(position),
    n = new Float32Array(normal),
    t = new Float32Array(uv);
  const idx = new Uint16Array(indices);
  const tangent = computeTangentVec4(p, n, t, idx).unwrap();
  return createMeshBuilder({ attributes: { position: p, normal: n, uv: t, tangent }, indices: idx })
    .build()
    .unwrap();
}
