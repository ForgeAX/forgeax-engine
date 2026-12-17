import {
  createBoxGeometry,
  createCylinderGeometry,
  createMeshBuilder,
  createSphereGeometry,
  meshAttributeChannels,
  packMeshTangentFrame32,
} from '@forgeax/engine/geometry';
import type { AssetGuid, MeshAsset } from '@forgeax/engine/types';
import { materialRef } from './material-ids.ts';
import { paletteSamples } from './surface-palette.ts';

export type Vec3 = readonly [number, number, number];
export type Mat3 = readonly [
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
];
export type RotationInput = Vec3 | Mat3 | readonly number[];

export interface RawKitShape {
  readonly attributeStorage?: undefined;
  readonly attributes: {
    readonly position: ArrayLike<number>;
    readonly normal: ArrayLike<number>;
    readonly uv: ArrayLike<number>;
  };
  readonly indices: Iterable<number>;
}

export type KitShape = MeshAsset | RawKitShape;

interface KitSectionBuffer {
  readonly p: number[];
  readonly n: number[];
  readonly uv: number[];
  readonly indices: number[];
}

const pi = Math.PI;
const identity: Mat3 = [1, 0, 0, 0, 1, 0, 0, 0, 1];
const box = createBoxGeometry(1, 1, 1).unwrap();
const ball = createSphereGeometry(1, 16, 10).unwrap();
const cylinders = new Map<number | string, MeshAsset>();

function rotation([x, y, z]: readonly number[]): Mat3 {
  const a = Math.cos(x!);
  const b = Math.sin(x!);
  const c = Math.cos(y!);
  const d = Math.sin(y!);
  const e = Math.cos(z!);
  const f = Math.sin(z!);
  return [
    c * e,
    -c * f,
    d,
    a * f + b * d * e,
    a * e - b * d * f,
    -b * c,
    b * f - a * d * e,
    b * e + a * d * f,
    a * c,
  ];
}

function transform(m: readonly number[], x: number, y: number, z: number): [number, number, number] {
  return [
    m[0]! * x + m[1]! * y + m[2]! * z,
    m[3]! * x + m[4]! * y + m[5]! * z,
    m[6]! * x + m[7]! * y + m[8]! * z,
  ];
}

export function patch(
  cols: number,
  rows: number,
  sample: (u: number, v: number) => readonly [readonly number[], readonly number[]],
  include?: (i: number, j: number) => boolean,
): RawKitShape {
  const p: number[] = [];
  const n: number[] = [];
  const uv: number[] = [];
  const indices: number[] = [];
  for (let j = 0; j <= rows; j++) {
    for (let i = 0; i <= cols; i++) {
      const [pos, normal] = sample(i / cols, j / rows);
      p.push(pos[0]!, pos[1]!, pos[2]!);
      n.push(normal[0]!, normal[1]!, normal[2]!);
      uv.push(i / cols, j / rows);
    }
  }
  function face(a: number, b: number, c: number): void {
    const ax = p[b * 3]! - p[a * 3]!;
    const ay = p[b * 3 + 1]! - p[a * 3 + 1]!;
    const az = p[b * 3 + 2]! - p[a * 3 + 2]!;
    const bx = p[c * 3]! - p[a * 3]!;
    const by = p[c * 3 + 1]! - p[a * 3 + 1]!;
    const bz = p[c * 3 + 2]! - p[a * 3 + 2]!;
    const normal = [ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx];
    const facing = normal.reduce((sum, v, i) => sum + v * (n[a * 3 + i]! + n[b * 3 + i]! + n[c * 3 + i]!), 0);
    if (facing < 0) indices.push(a, c, b);
    else indices.push(a, b, c);
  }
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < cols; i++) {
      if (include && !include(i, j)) continue;
      const a = j * (cols + 1) + i;
      face(a, a + 1, a + cols + 1);
      face(a + 1, a + cols + 2, a + cols + 1);
    }
  }
  return { attributes: { position: p, normal: n, uv }, indices };
}

export class Kit {
  readonly sections: Map<string, KitSectionBuffer>;
  readonly pipeSides: number;

  constructor({ pipeSides = 12 }: { readonly pipeSides?: number } = {}) {
    this.sections = new Map();
    this.pipeSides = pipeSides;
  }

  add(
    mat: string,
    shape: KitShape,
    pos: readonly number[],
    scale: readonly number[] = [1, 1, 1],
    rot: RotationInput = identity,
    tile = 0,
  ): void {
    const swatch = paletteSamples.get(mat);
    const section = swatch === undefined ? mat : 'port-palette';
    const b = this.sections.get(section) ?? { p: [], n: [], uv: [], indices: [] };
    this.sections.set(section, b);
    const base = b.p.length / 3;
    const channels = shape.attributeStorage
      ? meshAttributeChannels(shape as MeshAsset)
      : (shape as RawKitShape).attributes;
    const p = channels.position as ArrayLike<number>;
    const n = channels.normal as ArrayLike<number>;
    const uv = channels.uv as ArrayLike<number>;
    const r = rot.length === 3 ? rotation(rot) : rot;
    const sx = scale[0]!;
    const sy = scale[1]!;
    const sz = scale[2]!;
    const px = pos[0]!;
    const py = pos[1]!;
    const pz = pos[2]!;
    for (let i = 0; i < p.length; i += 3) {
      const v = transform(r, p[i]! * sx, p[i + 1]! * sy, p[i + 2]! * sz);
      const x = v[0] + px;
      const y = v[1] + py;
      const z = v[2] + pz;
      b.p.push(x, y, z);
      const N = transform(r, n[i]! / sx, n[i + 1]! / sy, n[i + 2]! / sz);
      const l = Math.hypot(N[0], N[1], N[2]) || 1;
      b.n.push(N[0] / l, N[1] / l, N[2] / l);
      if (swatch !== undefined) {
        b.uv.push(swatch, 0.5);
      } else if (tile) {
        const nx = Math.abs(N[0]);
        const ny = Math.abs(N[1]);
        const nz = Math.abs(N[2]);
        b.uv.push((nx > nz && nx > ny ? z : x) / tile, (ny > nx && ny > nz ? z : y) / tile);
      } else {
        b.uv.push(uv[(i / 3) * 2]!, uv[(i / 3) * 2 + 1]!);
      }
    }
    if (shape.indices) {
      for (const index of shape.indices) b.indices.push(index + base);
    }
  }

  box(
    m: string,
    x: number,
    y: number,
    z: number,
    w: number,
    h: number,
    d: number,
    r?: RotationInput,
    tile?: number,
  ): void {
    this.add(m, box, [x, y, z], [w, h, d], r, tile);
  }

  ell(
    m: string,
    x: number,
    y: number,
    z: number,
    a: number,
    b: number,
    c: number,
    r?: RotationInput,
  ): void {
    this.add(m, ball, [x, y, z], [a, b, c], r);
  }

  pipe(
    m: string,
    a: readonly number[],
    b: readonly number[],
    r: number,
    rb = r,
    sides = this.pipeSides,
    openEnded = false,
  ): void {
    const dx = b[0]! - a[0]!;
    const dy = b[1]! - a[1]!;
    const dz = b[2]! - a[2]!;
    const h = Math.hypot(dx, dy, dz);
    if (h < 0.00001) return;
    const v = [dx / h, dy / h, dz / h] as const;
    const l = Math.hypot(dx, dz);
    const u = l > 1e-6 ? ([dz / l, 0, -dx / l] as const) : ([1, 0, 0] as const);
    const w = [
      u[1] * v[2] - u[2] * v[1],
      u[2] * v[0] - u[0] * v[2],
      u[0] * v[1] - u[1] * v[0],
    ] as const;
    const ratio = rb / r;
    const key = sides === 12 && !openEnded ? ratio : [ratio, sides, openEnded].join('/');
    let shape = cylinders.get(key);
    if (!shape) {
      shape = createCylinderGeometry(ratio, 1, 1, sides, 1, openEnded).unwrap();
      cylinders.set(key, shape);
    }
    this.add(
      m,
      shape,
      [(a[0]! + b[0]!) / 2, (a[1]! + b[1]!) / 2, (a[2]! + b[2]!) / 2],
      [r, h, r],
      [u[0], v[0], w[0], u[1], v[1], w[1], u[2], v[2], w[2]],
    );
  }

  ring(
    m: string,
    x: number,
    y: number,
    z: number,
    r: number,
    t: number,
    arc = 2 * pi,
    rot?: RotationInput,
    segments = 64,
  ): void {
    this.add(
      m,
      patch(segments, 8, (u, v) => {
        const a = u * arc;
        const b = v * 2 * pi;
        const c = Math.cos(a);
        const s = Math.sin(a);
        const q = Math.cos(b);
        return [
          [(r + t * q) * c, (r + t * q) * s, t * Math.sin(b)],
          [q * c, q * s, Math.sin(b)],
        ];
      }),
      [x, y, z],
      [1, 1, 1],
      rot,
    );
  }

  finish(materialOverrides: Readonly<Record<string, AssetGuid>> = {}): MeshAsset {
    const materialSlots: { slotName: string; defaultMaterial: AssetGuid }[] = [];
    const sections: {
      materialSlot: number;
      attributes: { position: Float32Array; normal: Float32Array; uv: Float32Array };
      indices: number[];
    }[] = [];
    for (const [slotName, b] of this.sections) {
      materialSlots.push({
        slotName,
        defaultMaterial: materialOverrides[slotName] ?? materialRef(slotName),
      });
      sections.push({
        materialSlot: sections.length,
        attributes: {
          position: new Float32Array(b.p),
          normal: new Float32Array(b.n),
          uv: new Float32Array(b.uv),
        },
        indices: b.indices,
      });
    }
    const mesh = createMeshBuilder({ materialSlots, sections }).build().unwrap();
    return packMeshTangentFrame32(mesh).unwrap();
  }
}
