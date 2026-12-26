import { meshFromInterleaved } from '@forgeax/engine/geometry';
import type { MeshAsset } from '@forgeax/engine/types';

type V3 = [number, number, number];

function pushQuad(
  verts: number[],
  indices: number[],
  a: V3,
  b: V3,
  c: V3,
  d: V3,
  normal?: V3,
) {
  const base = verts.length / 8;
  const e1: V3 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
  const e2: V3 = [d[0] - a[0], d[1] - a[1], d[2] - a[2]];
  let nx = normal ? normal[0] : e1[1] * e2[2] - e1[2] * e2[1];
  let ny = normal ? normal[1] : e1[2] * e2[0] - e1[0] * e2[2];
  let nz = normal ? normal[2] : e1[0] * e2[1] - e1[1] * e2[0];
  const len = Math.hypot(nx, ny, nz) || 1;
  nx /= len;
  ny /= len;
  nz /= len;
  const pts: readonly [V3, number, number][] = [
    [a, 0, 0],
    [b, 1, 0],
    [c, 1, 1],
    [d, 0, 1],
  ];
  for (const [p, u, v] of pts) {
    verts.push(p[0], p[1], p[2], nx, ny, nz, u, v);
  }
  indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
}

function pushTri(verts: number[], indices: number[], a: V3, b: V3, c: V3) {
  const base = verts.length / 8;
  const e1: V3 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
  const e2: V3 = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
  let nx = e1[1] * e2[2] - e1[2] * e2[1];
  let ny = e1[2] * e2[0] - e1[0] * e2[2];
  let nz = e1[0] * e2[1] - e1[1] * e2[0];
  const len = Math.hypot(nx, ny, nz) || 1;
  nx /= len;
  ny /= len;
  nz /= len;
  verts.push(
    a[0], a[1], a[2], nx, ny, nz, 0.5, 1,
    b[0], b[1], b[2], nx, ny, nz, 0, 0,
    c[0], c[1], c[2], nx, ny, nz, 1, 0,
  );
  indices.push(base, base + 1, base + 2);
}

/**
 * 纯程序化 3D 地面任务向下指箭头：
 * 尖端位于 y = 0 精准指向下方地面，总高 1.48m，八棱立体造型配倒锥箭尖与箭杆。
 */
export function buildDownwardArrowMesh(): MeshAsset {
  const verts: number[] = [];
  const indices: number[] = [];
  const segs = 12;

  // 竖直放样截面 [y, radius]
  const profile: readonly [number, number][] = [
    [0.0, 0.012],
    [0.58, 0.38],
    [0.60, 0.36],
    [0.60, 0.145],
    [1.38, 0.165],
    [1.46, 0.11],
    [1.48, 0.01],
  ];

  for (let s = 0; s < profile.length - 1; s++) {
    const [y0, r0] = profile[s]!;
    const [y1, r1] = profile[s + 1]!;
    for (let i = 0; i < segs; i++) {
      const a0 = (i / segs) * Math.PI * 2;
      const a1 = ((i + 1) / segs) * Math.PI * 2;
      const p00: V3 = [Math.cos(a0) * r0, y0, Math.sin(a0) * r0];
      const p10: V3 = [Math.cos(a1) * r0, y0, Math.sin(a1) * r0];
      const p11: V3 = [Math.cos(a1) * r1, y1, Math.sin(a1) * r1];
      const p01: V3 = [Math.cos(a0) * r1, y1, Math.sin(a0) * r1];
      pushQuad(verts, indices, p00, p01, p11, p10);
    }
  }

  return meshFromInterleaved(new Float32Array(verts), new Uint16Array(indices)).unwrap();
}

/**
 * 纯程序化 3D 地面任务脉冲光圈：
 * 贴近地面的立体发光圆环（内径 0.62m，外径 0.88m，厚度 0.045m）。
 */
export const GUIDE_RING_OUTER_RADIUS = 0.88;

export function buildBeaconRingMesh(): MeshAsset {
  const verts: number[] = [];
  const indices: number[] = [];
  const segs = 32;
  const rIn = 0.62;
  const rOut = GUIDE_RING_OUTER_RADIUS;
  const h = 0.045;

  for (let i = 0; i < segs; i++) {
    const a0 = (i / segs) * Math.PI * 2;
    const a1 = ((i + 1) / segs) * Math.PI * 2;
    const c0 = Math.cos(a0), s0 = Math.sin(a0);
    const c1 = Math.cos(a1), s1 = Math.sin(a1);

    const ti0: V3 = [c0 * rIn, h, s0 * rIn];
    const to0: V3 = [c0 * rOut, h, s0 * rOut];
    const to1: V3 = [c1 * rOut, h, s1 * rOut];
    const ti1: V3 = [c1 * rIn, h, s1 * rIn];

    const bi0: V3 = [c0 * rIn, 0, s0 * rIn];
    const bo0: V3 = [c0 * rOut, 0, s0 * rOut];
    const bo1: V3 = [c1 * rOut, 0, s1 * rOut];
    const bi1: V3 = [c1 * rIn, 0, s1 * rIn];

    // 顶面（朝 +Y）
    pushQuad(verts, indices, ti0, ti1, to1, to0, [0, 1, 0]);
    // 外侧面
    pushQuad(verts, indices, bo0, to0, to1, bo1);
    // 内侧面
    pushQuad(verts, indices, ti0, bi0, bi1, ti1);
    // 底面（朝 -Y）
    pushQuad(verts, indices, bi0, bo0, bo1, bi1, [0, -1, 0]);
  }

  return meshFromInterleaved(new Float32Array(verts), new Uint16Array(indices)).unwrap();
}

/**
 * 纯程序化 3D 方向引导箭头：
 * 箭头立在竖直平面上、朝 +Z 指出目标，并沿 X 挤出厚度。
 * 无论平视、俯视还是侧看，都能看到一块有体积的箭头，而不是一条贴地的细边。
 */
export function buildCompassArrowMesh(): MeshAsset {
  const verts: number[] = [];
  const indices: number[] = [];
  // 轮廓在 YZ 平面：Y 向上，Z 指向目标。顺序为俯视 +X 时的逆时针。
  const profile: ReadonlyArray<readonly [number, number]> = [
    [0, 0.34],
    [0.16, 0.04],
    [0.062, 0.09],
    [0.072, -0.22],
    [0, -0.13],
    [-0.072, -0.22],
    [-0.062, 0.09],
    [-0.16, 0.04],
  ];
  const half = 0.055;
  const n = profile.length;
  const at = (y: number, z: number, x: number): V3 => [x, y, z];

  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const a = profile[i]!;
    const b = profile[j]!;
    pushQuad(
      verts,
      indices,
      at(a[0], a[1], half),
      at(b[0], b[1], half),
      at(b[0], b[1], -half),
      at(a[0], a[1], -half),
    );
  }

  for (let i = 1; i < n - 1; i++) {
    const p0 = profile[0]!;
    const pi = profile[i]!;
    const pj = profile[i + 1]!;
    pushTri(verts, indices, at(p0[0], p0[1], half), at(pj[0], pj[1], half), at(pi[0], pi[1], half));
    pushTri(verts, indices, at(p0[0], p0[1], -half), at(pi[0], pi[1], -half), at(pj[0], pj[1], -half));
  }

  return meshFromInterleaved(new Float32Array(verts), new Uint16Array(indices)).unwrap();
}

/** Flat chevron in the XZ plane, pointing along +Z. Two convex quads avoid overlapping faces. */
export function buildGroundChevronMesh(): MeshAsset {
  const verts: number[] = [], indices: number[] = [];
  const tip: V3 = [0, 0, 0.34], inset: V3 = [0, 0, 0.08];
  pushQuad(verts, indices, [-0.5, 0, -0.25], tip, inset, [-0.5, 0, -0.52], [0, 1, 0]);
  pushQuad(verts, indices, tip, [0.5, 0, -0.25], [0.5, 0, -0.52], inset, [0, 1, 0]);
  return meshFromInterleaved(new Float32Array(verts), new Uint16Array(indices)).unwrap();
}

/** 转弯圆弧的一段直条，沿 +Z，竖直高度在 Y。拼起来就是弯曲的指引弧。 */
export const GUIDE_TURN_ARC_SEGMENTS = 14;
export const GUIDE_ARC_SEGMENT_LENGTH = 0.2;

export function buildGuideArcSegmentMesh(): MeshAsset {
  const verts: number[] = [];
  const indices: number[] = [];
  const x = 0.012;
  const y = 0.016;
  const z = GUIDE_ARC_SEGMENT_LENGTH / 2;
  const p = (px: number, py: number, pz: number): V3 => [px, py, pz];
  pushQuad(verts, indices, p(-x, -y, z), p(x, -y, z), p(x, y, z), p(-x, y, z));
  pushQuad(verts, indices, p(x, -y, -z), p(-x, -y, -z), p(-x, y, -z), p(x, y, -z));
  pushQuad(verts, indices, p(-x, y, z), p(x, y, z), p(x, y, -z), p(-x, y, -z));
  pushQuad(verts, indices, p(-x, -y, -z), p(x, -y, -z), p(x, -y, z), p(-x, -y, z));
  pushQuad(verts, indices, p(x, -y, z), p(x, -y, -z), p(x, y, -z), p(x, y, z));
  pushQuad(verts, indices, p(-x, -y, -z), p(-x, -y, z), p(-x, y, z), p(-x, y, -z));
  return meshFromInterleaved(new Float32Array(verts), new Uint16Array(indices)).unwrap();
}
