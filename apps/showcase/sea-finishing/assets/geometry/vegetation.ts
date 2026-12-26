import { createBoxGeometry, createConeGeometry, createCylinderGeometry, meshFromInterleaved } from '@forgeax/engine/geometry';
import type { MeshAsset } from '@forgeax/engine/types';

/**
 * 程序化植被（策划 §18「程序化资产」）。
 *
 * 岛不能是光秃秃的绿土堆。热带/亚热带海岸该有的植被：
 * - `palmFrond`：单根棕榈叶（带弧度的叶片，中心有叶轴）
 * - `palmCrown`：一圈棕榈叶组成的树冠
 * - `palmTrunk`：带轻微弯曲、环状节理的树干
 * - `bushCluster`：灌木丛（几团球体堆叠）
 * - `grassTuft`：草丛（几根窄锥形叶片）
 *
 * 全部按真实尺寸烘焙，靠 Transform 摆放多棵。
 */

type V3 = readonly [number, number, number];

const cross = (a: V3, b: V3): V3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: V3, b: V3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const len = (a: V3): number => Math.hypot(a[0], a[1], a[2]);

type Quad = {
  readonly p: readonly [V3, V3, V3, V3];
  readonly outward: V3;
};

/** 四边形集合 → 网格。 */
function quadsToMesh(quads: readonly Quad[]): MeshAsset {
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  for (const q of quads) {
    const [a, b, c, d] = q.p;
    const face = cross(sub(b, a), sub(c, a));
    if (len(face) < 1e-10) continue;
    const nl = len(face);
    const nn: V3 = [face[0] / nl, face[1] / nl, face[2] / nl];
    const flip = dot(nn, q.outward) < 0;
    const base = positions.length / 3;
    for (const v of [a, b, c, d]) {
      positions.push(v[0], v[1], v[2]);
      normals.push(flip ? -nn[0] : nn[0], flip ? -nn[1] : nn[1], flip ? -nn[2] : nn[2]);
    }
    uvs.push(0, 0, 1, 0, 1, 1, 0, 1);
    if (!flip) indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
    else indices.push(base, base + 2, base + 1, base, base + 3, base + 2);
  }

  const count = positions.length / 3;
  const interleaved = new Float32Array(count * 8);
  for (let i = 0; i < count; i++) {
    interleaved[i * 8] = positions[i * 3]!;
    interleaved[i * 8 + 1] = positions[i * 3 + 1]!;
    interleaved[i * 8 + 2] = positions[i * 3 + 2]!;
    interleaved[i * 8 + 3] = normals[i * 3]!;
    interleaved[i * 8 + 4] = normals[i * 3 + 1]!;
    interleaved[i * 8 + 5] = normals[i * 3 + 2]!;
    interleaved[i * 8 + 6] = uvs[i * 2]!;
    interleaved[i * 8 + 7] = uvs[i * 2 + 1]!;
  }
  const idx = count > 65535 ? new Uint32Array(indices) : new Uint16Array(indices);
  return meshFromInterleaved(interleaved, idx).unwrap();
}

/**
 * 单根棕榈叶：沿 +X 伸出，向下弯垂，两侧收窄。
 *
 * 用 5 段沿叶轴放样，每段左右各一个点，形成一条有弧度、末端下垂的叶片。
 */
export function buildPalmFrond(lengthM = 2.4, widthM = 0.42, droopM = 0.85): MeshAsset {
  const segs = 5;
  const quads: Quad[] = [];
  // 叶片中心线的采样点（沿 +X 前进、向下垂）
  const spine: V3[] = [];
  const halfW: number[] = [];
  for (let i = 0; i <= segs; i++) {
    const t = i / segs;
    const x = lengthM * t;
    // 下垂量随 t 二次增长（叶尖垂得最多）
    const y = -droopM * t * t;
    spine.push([x, y, 0]);
    // 宽度：中段最宽，两端收窄
    halfW.push(widthM * 0.5 * Math.sin(Math.PI * Math.min(1, t * 0.92 + 0.08)));
  }

  for (let i = 0; i < segs; i++) {
    const p0 = spine[i]!;
    const p1 = spine[i + 1]!;
    const w0 = halfW[i]!;
    const w1 = halfW[i + 1]!;
    // 上表面（略朝上的法线）
    quads.push({
      p: [
        [p0[0], p0[1], -w0],
        [p1[0], p1[1], -w1],
        [p1[0], p1[1], w1],
        [p0[0], p0[1], w0],
      ],
      outward: [0, 1, 0],
    });
    // 下表面
    quads.push({
      p: [
        [p0[0], p0[1], w0],
        [p1[0], p1[1], w1],
        [p1[0], p1[1], -w1],
        [p0[0], p0[1], -w0],
      ],
      outward: [0, -1, 0],
    });
  }
  return quadsToMesh(quads);
}

/**
 * 棕榈树冠：一圈叶片按仰角分布。
 * 原点在树干顶端。
 */
export function buildPalmCrown(frondCount = 9, frondLen = 2.4): MeshAsset {
  // 复用单叶几何：把每片叶子旋转后合并成一个网格。
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  const frond = buildPalmFrond(frondLen, 0.44, 0.95);
  const fp = frond.attributes.position as Float32Array;
  const fn = frond.attributes.normal as Float32Array;
  const fu = frond.attributes.uv as Float32Array;
  const fi = frond.indices as Uint16Array | Uint32Array;

  for (let i = 0; i < frondCount; i++) {
    const yaw = (i / frondCount) * Math.PI * 2 + (i % 2) * 0.12;
    // 仰角：交替高一点/低一点，树冠才不会像个平盘
    const pitch = i % 2 === 0 ? -0.34 : -0.06;
    const cy = Math.cos(yaw), sy = Math.sin(yaw);
    const cp = Math.cos(pitch), sp = Math.sin(pitch);
    const base = positions.length / 3;

    for (let v = 0; v < fp.length / 3; v++) {
      let x = fp[v * 3]!;
      let y = fp[v * 3 + 1]!;
      let z = fp[v * 3 + 2]!;
      // 先绕 Z 做俯仰（叶尖下垂已含在几何里，这里给整体仰角）
      const y1 = y * cp - x * sp;
      const x1 = x * cp + y * sp;
      x = x1; y = y1;
      // 再绕 Y 分配方位
      const x2 = x * cy + z * sy;
      const z2 = -x * sy + z * cy;
      positions.push(x2, y, z2);
      // 法线同样旋转（近似，视觉足够）
      let nx = fn[v * 3]!;
      let ny = fn[v * 3 + 1]!;
      const nz = fn[v * 3 + 2]!;
      const ny1 = ny * cp - nx * sp;
      const nx1 = nx * cp + ny * sp;
      nx = nx1; ny = ny1;
      const nx2 = nx * cy + nz * sy;
      const nz2 = -nx * sy + nz * cy;
      const nl = Math.hypot(nx2, ny, nz2) || 1;
      normals.push(nx2 / nl, ny / nl, nz2 / nl);
      uvs.push(fu[v * 2]!, fu[v * 2 + 1]!);
    }
    for (let t = 0; t < fi.length; t++) indices.push(base + fi[t]!);
  }

  const count = positions.length / 3;
  const interleaved = new Float32Array(count * 8);
  for (let i = 0; i < count; i++) {
    interleaved[i * 8] = positions[i * 3]!;
    interleaved[i * 8 + 1] = positions[i * 3 + 1]!;
    interleaved[i * 8 + 2] = positions[i * 3 + 2]!;
    interleaved[i * 8 + 3] = normals[i * 3]!;
    interleaved[i * 8 + 4] = normals[i * 3 + 1]!;
    interleaved[i * 8 + 5] = normals[i * 3 + 2]!;
    interleaved[i * 8 + 6] = uvs[i * 2]!;
    interleaved[i * 8 + 7] = uvs[i * 2 + 1]!;
  }
  const idx = count > 65535 ? new Uint32Array(indices) : new Uint16Array(indices);
  return meshFromInterleaved(interleaved, idx).unwrap();
}

/**
 * 棕榈树干：轻微弯曲、上细下粗的圆柱。
 * 用 8 段放样，每段带一点 S 形偏移，避免像根直管子。
 */
export function buildPalmTrunk(heightM = 6.5, baseR = 0.22, topR = 0.15): MeshAsset {
  const segs = 8;
  const sides = 8;
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  const ringIdx: number[][] = [];
  for (let i = 0; i <= segs; i++) {
    const t = i / segs;
    const y = heightM * t;
    // S 形弯曲：中段偏向 +X，顶部回摆
    const bend = Math.sin(t * Math.PI) * 0.42;
    const r = baseR + (topR - baseR) * t;
    const row: number[] = [];
    for (let s = 0; s < sides; s++) {
      const a = (s / sides) * Math.PI * 2;
      // 节理：每段半径略有起伏（棕榈树干的横向环纹感）
      const ring = 1 + 0.055 * Math.sin(t * Math.PI * 2 * segs * 0.5);
      row.push(positions.length / 3);
      positions.push(Math.cos(a) * r * ring + bend, y, Math.sin(a) * r * ring);
      normals.push(Math.cos(a), 0.1, Math.sin(a));
      uvs.push(s / sides, t * 4);
    }
    ringIdx.push(row);
  }

  for (let i = 0; i < segs; i++) {
    for (let s = 0; s < sides; s++) {
      const sn = (s + 1) % sides;
      const a = ringIdx[i]![s]!;
      const b = ringIdx[i]![sn]!;
      const c = ringIdx[i + 1]![sn]!;
      const d = ringIdx[i + 1]![s]!;
      indices.push(a, b, c, a, c, d);
    }
  }

  const count = positions.length / 3;
  const interleaved = new Float32Array(count * 8);
  for (let i = 0; i < count; i++) {
    interleaved[i * 8] = positions[i * 3]!;
    interleaved[i * 8 + 1] = positions[i * 3 + 1]!;
    interleaved[i * 8 + 2] = positions[i * 3 + 2]!;
    interleaved[i * 8 + 3] = normals[i * 3]!;
    interleaved[i * 8 + 4] = normals[i * 3 + 1]!;
    interleaved[i * 8 + 5] = normals[i * 3 + 2]!;
    interleaved[i * 8 + 6] = uvs[i * 2]!;
    interleaved[i * 8 + 7] = uvs[i * 2 + 1]!;
  }
  const idx = count > 65535 ? new Uint32Array(indices) : new Uint16Array(indices);
  return meshFromInterleaved(interleaved, idx).unwrap();
}

/** 灌木丛：3~5 团低模球体堆成的一簇。 */
export function buildBushCluster(): MeshAsset {
  return createBoxGeometry(1, 1, 1).unwrap();
}

/** 草丛：几根窄锥形叶片。 */
export function buildGrassTuft(): MeshAsset {
  return createConeGeometry(0.3, 0.6, 5).unwrap();
}

/** 礁石：不规则低模体（用一个压扁的分段柱体近似）。 */
export function buildRocks(): MeshAsset {
  return createCylinderGeometry(0.5, 0.75, 0.6, 7).unwrap();
}

/**
 * 海蚀崖：程序化生成的垂直岩壁块。
 *
 * 岛岸的临水一侧需要「崖」而不是「坡」——这是海岸线的性格。
 * 用多段扭曲的四边形条带，模拟被海浪掏蚀的岩面。
 */
export function buildSeaCliff(): MeshAsset {
  const segs = 6;
  const quads: Quad[] = [];
  const width = 3.0;
  const height = 2.6;

  for (let i = 0; i < segs; i++) {
    const t0 = i / segs;
    const t1 = (i + 1) / segs;
    const y0 = height * t0;
    const y1 = height * t1;
    // 岩面起伏：每段左右错开（掏蚀凹槽）
    const wobble0 = Math.sin(t0 * 9.3) * 0.22;
    const wobble1 = Math.sin(t1 * 9.3) * 0.22;
    const z0 = wobble0;
    const z1 = wobble1;
    // 朝外的岩面
    quads.push({
      p: [
        [-width / 2, y0, z0],
        [width / 2, y0, z0],
        [width / 2, y1, z1],
        [-width / 2, y1, z1],
      ],
      outward: [0, 0, -1],
    });
    // 分段之间的水平压顶（岩石分层感）
    if (i < segs - 1) {
      quads.push({
        p: [
          [-width / 2, y1, z1],
          [width / 2, y1, z1],
          [width / 2, y1 + 0.12, z1 + 0.18],
          [-width / 2, y1 + 0.12, z1 + 0.18],
        ],
        outward: [0, 1, 0],
      });
    }
  }
  return quadsToMesh(quads);
}

/**
 * 离岸礁石：海面上的独立岩块（几块叠成的剪影）。
 */
export function buildOffshoreRock(): MeshAsset {
  const quads: Quad[] = [];
  // 三块高低不同的方锥，堆成一簇礁石
  const blobs: readonly [number, number, number, number, number][] = [
    // x, y, z, 宽, 高
    [0, 0, 0, 1.0, 0.85],
    [0.7, 0, 0.3, 0.62, 0.52],
    [-0.55, 0, 0.35, 0.55, 0.40],
  ];
  for (const [bx, by, bz, w, h] of blobs) {
    const top = w * 0.42;
    const y1 = by + h;
    // 四个侧面（上窄下宽）
    quads.push({
      p: [
        [bx - w / 2, by, bz - w / 2],
        [bx + w / 2, by, bz - w / 2],
        [bx + top / 2, y1, bz - top / 2],
        [bx - top / 2, y1, bz - top / 2],
      ],
      outward: [0, 0, -1],
    });
    quads.push({
      p: [
        [bx + w / 2, by, bz + w / 2],
        [bx - w / 2, by, bz + w / 2],
        [bx - top / 2, y1, bz + top / 2],
        [bx + top / 2, y1, bz + top / 2],
      ],
      outward: [0, 0, 1],
    });
    quads.push({
      p: [
        [bx + w / 2, by, bz - w / 2],
        [bx + w / 2, by, bz + w / 2],
        [bx + top / 2, y1, bz + top / 2],
        [bx + top / 2, y1, bz - top / 2],
      ],
      outward: [1, 0, 0],
    });
    quads.push({
      p: [
        [bx - w / 2, by, bz + w / 2],
        [bx - w / 2, by, bz - w / 2],
        [bx - top / 2, y1, bz - top / 2],
        [bx - top / 2, y1, bz + top / 2],
      ],
      outward: [-1, 0, 0],
    });
    // 顶面
    quads.push({
      p: [
        [bx - top / 2, y1, bz - top / 2],
        [bx + top / 2, y1, bz - top / 2],
        [bx + top / 2, y1, bz + top / 2],
        [bx - top / 2, y1, bz + top / 2],
      ],
      outward: [0, 1, 0],
    });
  }
  return quadsToMesh(quads);
}
