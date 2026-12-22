import { createMeshBuilder } from '@forgeax/engine/geometry';
import type { PackageId } from '@forgeax/engine/pack/source';
import type { MeshAsset } from '@forgeax/engine/types';
import { assetGuid } from './asset-refs.ts';
import { tau } from './prng.ts';

export type V = [number, number, number];
export const white: V = [1, 1, 1];
export const up: V = [0, 1, 0];
export const add = (a: V, b: V): V => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const sub = (a: V, b: V): V => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const mul = (a: V, s: number): V => [a[0] * s, a[1] * s, a[2] * s];
export const dot = (a: V, b: V) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a: V, b: V): V => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
export const unit = (a: V) => mul(a, 1 / Math.sqrt(dot(a, a)));
export const polar = (angle: number, radius: number, y = 0): V => [
  radius * Math.cos(angle),
  y,
  radius * Math.sin(angle),
];
export const lerp = (a: V, b: V, t: number) => add(a, mul(sub(b, a), t));

export class Surface {
  position: number[] = [];
  normal: number[] = [];
  tangent: number[] = [];
  color: number[] = [];
  uv: number[] = [];
  indices: number[] = [];

  vertex(p: V, normal: V, uAxis: V, vAxis: V, u: number, v: number, c = white) {
    const n = unit(normal);
    let t = sub(uAxis, mul(n, dot(n, uAxis)));
    if (dot(t, t) < 1e-12) t = cross(n, Math.abs(n[1]) < 0.9 ? up : [1, 0, 0]);
    t = unit(t);
    this.position.push(...p);
    this.normal.push(...n);
    this.tangent.push(...t, dot(cross(n, t), vAxis) < 0 ? -1 : 1);
    this.color.push(...c, 1);
    this.uv.push(u, v);
  }

  grid(cols: number, rows: number, emit: (i: number, j: number) => void) {
    const start = this.position.length / 3;
    for (let j = 0; j <= rows; j++)
      for (let i = 0; i <= cols; i++) {
        emit(i, j);
        if (i < cols && j < rows) {
          const a = start + j * (cols + 1) + i,
            b = a + cols + 1;
          this.indices.push(a, a + 1, b, b, a + 1, b + 1);
        }
      }
  }

  quad(a: V, b: V, c: V, d: V, color = white, normal?: V, u = 1, v = 1) {
    const x = sub(b, a),
      y = sub(d, a),
      n = normal ?? cross(x, y);
    this.grid(1, 1, (i, j) => this.vertex(j ? (i ? c : d) : i ? b : a, n, x, y, i * u, j * v, color));
  }

  // Parallel transport keeps the bark continuous through bends.
  tube(path: V[], radii: number[], sides: number, tint = white, fluting = 0) {
    let axis: V = Math.abs(unit(sub(path[1], path[0]))[0]) < 0.9 ? [1, 0, 0] : up;
    let length = 0;
    const frames = path.map((p, j) => {
      const lo = Math.max(0, j - 1),
        hi = Math.min(path.length - 1, j + 1);
      const delta = sub(path[hi], path[lo]),
        dir = unit(delta);
      axis = unit(sub(axis, mul(dir, dot(axis, dir))));
      if (j) length += Math.hypot(...sub(p, path[j - 1]));
      return {
        axis,
        side: cross(dir, axis),
        dir,
        length,
        slope: (radii[lo] - radii[hi]) / Math.hypot(...delta),
      };
    });
    this.grid(sides, path.length - 1, (i, j) => {
      const f = frames[j],
        a = (tau * i) / sides;
      const radial = add(mul(f.axis, Math.cos(a)), mul(f.side, Math.sin(a)));
      const r = radii[j] * (1 + fluting * Math.sin(7 * a + j * 0.23));
      this.vertex(
        add(path[j], mul(radial, r)),
        add(radial, mul(f.dir, f.slope)),
        cross(f.dir, radial),
        f.dir,
        (i / sides) * Math.max(1, Math.round(radii[0] * 5)),
        f.length / 2,
        tint,
      );
    });
  }
}

export function mesh(id: PackageId, parts: Record<string, Surface>): MeshAsset {
  const materialSlots = Object.keys(parts).map((slotName) => ({
    slotName,
    sourceKey: 'slot:' + slotName,
    defaultMaterial: assetGuid(id, 'material/' + slotName),
  }));
  const sections = Object.values(parts).map((s, materialSlot) => ({
    materialSlot,
    indices: s.indices,
    attributes: {
      position: Float32Array.from(s.position),
      normal: Float32Array.from(s.normal),
      tangent: Float32Array.from(s.tangent),
      color: Float32Array.from(s.color),
      uv: Float32Array.from(s.uv),
    },
  }));
  return { ...createMeshBuilder({ materialSlots, sections }).build().unwrap(), materialSlots };
}
