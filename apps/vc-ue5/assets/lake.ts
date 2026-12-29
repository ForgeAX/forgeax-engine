import { meshFromInterleaved } from '@forgeax/engine/geometry';
import { SLW_LAKE_BOUNDS as lake } from './terrain.ts';

const tau = Math.PI * 2;
const { sin, cos } = Math;
export const lakeDepth = lake.surfaceY - lake.bedY;
const ease = (x: number) => {
  const t = Math.max(0, Math.min(1, x));
  return t * t * (3 - 2 * t);
};

// A shared radial shoreline defines the basin, water spline and the dry bank.
export function shoreRadius(a: number) {
  return (
    78 +
    6 * cos(2 * a + 1.4) +
    5 * sin(3 * a - 1.1) +
    3.8 * sin(5 * a + 2.2) +
    2.1 * cos(8 * a - 0.7) +
    1.2 * sin(13 * a + 0.6) +
    0.65 * cos(21 * a)
  );
}
export const shoreline = Array.from({ length: 128 }, (_, i) => {
  const a = (tau * i) / 128;
  const r = shoreRadius(a);
  return [lake.centerX + r * cos(a), lake.centerZ + r * sin(a)] as const;
});

export function lakeElevation(x: number, z: number) {
  const dx = x - lake.centerX,
    dz = z - lake.centerZ;
  const a = Math.atan2(dz, dx);
  const r = Math.hypot(dx, dz);
  const d = r - shoreRadius(a);
  const shelf =
    0.18 * sin(x * 1.2 + z * 0.45) +
    0.14 * cos(z * 0.9 - x * 0.45) +
    0.35 * sin(x * 0.39) * cos(z * 0.24);
  if (d <= 0) {
    const depth = -d;
    const slope = 0.14 * depth + 0.006 * depth * depth;
    const deep = ease((depth - 14) / 39);
    return (
      lake.surfaceY -
      Math.min(lakeDepth, slope * (1 - deep) + lakeDepth * deep) +
      shelf * ease(depth / 5) * (1 - deep)
    );
  }
  const ridge =
    9 +
    3 * sin(3 * a) +
    2 * cos(5 * a) +
    2.5 * sin(0.13 * x + 0.2 * z) +
    1.5 * cos(0.19 * x - 0.16 * z);
  const bank = lake.surfaceY + 0.26 * Math.min(d, 12) + ease(d / 20) * ridge + shelf * ease(d / 3);
  const edge = Math.min(x - lake.minX, lake.maxX - x, z - lake.minZ, lake.maxZ - z);
  return -0.005 + (bank + 0.005) * ease(edge / 20);
}

export function lakeBasinMesh() {
  const divisions = 240,
    stride = divisions + 1;
  const verts = new Float32Array(stride * stride * 8),
    indices = new Uint16Array(divisions * divisions * 6);
  let next = 0;
  for (let j = 0; j <= divisions; j++)
    for (let i = 0; i <= divisions; i++) {
      const x = lake.minX + ((lake.maxX - lake.minX) * i) / divisions;
      const z = lake.minZ + ((lake.maxZ - lake.minZ) * j) / divisions;
      const h = lakeElevation(x, z);
      const nx = lakeElevation(x - 0.5, z) - lakeElevation(x + 0.5, z);
      const nz = lakeElevation(x, z - 0.5) - lakeElevation(x, z + 0.5);
      const m = Math.hypot(nx, 1, nz);
      const index = j * stride + i;
      verts.set([x, h, z, nx / m, 1 / m, nz / m, x, z], index * 8);
      if (i < divisions && j < divisions) {
        indices.set(
          [index, index + stride, index + 1, index + 1, index + stride, index + stride + 1],
          next,
        );
        next += 6;
      }
    }
  return meshFromInterleaved(verts, indices);
}

// Cook the shoreline into two static draws. Reuse identical positions on ring
// seams and embed the bases in the sampled terrain rather than the water plane.
export function lakeShoreMeshes() {
  let seed = 16381;
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  type Batch = { v: number[]; i: number[] };
  const conifers: Batch = { v: [], i: [] },
    rocks: Batch = { v: [], i: [] };
  function rings(
    batch: Batch,
    x: number,
    y: number,
    z: number,
    radius: number,
    height: number,
    shape: readonly (readonly [number, number])[],
    sides: number,
    tree: boolean,
  ) {
    const phase = random() * tau;
    const aspect = 0.65 + 0.35 * random();
    const lean = (random() - 0.5) * radius * 0.45;
    let prev = -1;
    for (let k = 0; k < shape.length; k++) {
      const [h, r] = shape[k];
      const first = batch.v.length / 8;
      for (let j = 0; j < sides; j++) {
        const a = (j * tau) / sides + phase;
        const size = radius * r * (0.84 + 0.3 * random());
        const dx = cos(a),
          dz = sin(a);
        const bump = tree ? (j % 2 === 0 ? -0.035 : 0.024) * r : (random() - 0.5) * 0.1 * r;
        const ny = tree ? 0.34 + random() * 0.24 : (h - 0.28) * 1.9;
        const inv = 1 / Math.hypot(dx, ny, dz / aspect);
        batch.v.push(
          x + size * dx + h * lean,
          y + height * (h + bump),
          z + size * aspect * dz,
          dx * inv,
          ny * inv,
          (dz / aspect) * inv,
          j / sides,
          h,
        );
        if (prev >= 0) {
          const n = (j + 1) % sides;
          batch.i.push(prev + j, first + j, prev + n, prev + n, first + j, first + n);
        }
      }
      prev = first;
    }
  }
  const crown = [
    [-0.18, 0.08],
    [0.18, 0.075],
    [0.2, 1],
    [0.5, 0.28],
    [0.42, 0.79],
    [0.69, 0.21],
    [0.61, 0.61],
    [0.84, 0.14],
    [0.78, 0.39],
    [1, 0.002],
  ] as const;
  const pebble = [
    [-0.65, 0.7],
    [0, 1],
    [0.45, 0.86],
    [0.76, 0.51],
    [0.85, 0.002],
  ] as const;
  for (let i = 0; i < 950; i++) {
    const angle = random() * tau;
    const radius = shoreRadius(angle) + 4 + random() * 26;
    const x = lake.centerX + radius * cos(angle),
      z = lake.centerZ + radius * sin(angle);
    if (Math.max(Math.abs(x - lake.centerX), Math.abs(z - lake.centerZ)) > 108) continue;
    const y = lakeElevation(x, z);
    if (y < 0.25 || sin(0.19 * x) + cos(0.21 * z) + sin(0.08 * z + 0.11 * x) < -0.8) continue;
    const height = 2.7 + random() ** 1.5 * 9.5;
    rings(conifers, x, y, z, height * (0.12 + 0.085 * random()), height, crown, 8, true);
  }
  for (let i = 0; i < 155; i++) {
    const a = tau * random(),
      r = shoreRadius(a) - random() * 13 + 3;
    const scale = 0.35 + random() ** 2 * 1.65;
    for (let n = 0; n < 7; n++) {
      const x = lake.centerX + r * cos(a) + (random() - 0.5) * scale * 6;
      const z = lake.centerZ + r * sin(a) + (random() - 0.5) * scale * 6;
      const size = n === 0 ? scale : scale * (0.08 + 0.45 * random());
      rings(
        rocks,
        x,
        lakeElevation(x, z) - size * 0.06,
        z,
        size,
        size * (0.54 + 0.75 * random()),
        pebble,
        8,
        false,
      );
    }
  }
  const bake = ({ v, i }: Batch) =>
    meshFromInterleaved(new Float32Array(v), new Uint32Array(i)).unwrap();
  return { rocks: bake(rocks), conifers: bake(conifers) };
}
