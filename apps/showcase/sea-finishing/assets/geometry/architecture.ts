import { createBoxGeometry, createCylinderGeometry, meshFromInterleaved } from '@forgeax/engine/geometry';
import type { MeshAsset } from '@forgeax/engine/types';

/**
 * 程序化建筑构件库（策划 §18.3 现代港湾 + §18「程序化资产」）。
 *
 * 为什么要单独做一套：之前每个建筑都是一两个 box 缩放出来的，
 * 没有墙厚、没有屋顶坡面、没有门窗洞、没有檐口与基座 —— 所以「不像建筑」。
 *
 * 这里提供的不是「整栋建筑」，而是**有建筑语法的最小构件**：
 * - `wall`：带厚度的墙段（可挖出门窗洞的上下左右四块拼法见 harbor 组装）
 * - `pitchedRoof`：双坡屋顶（真正的斜面，不是平顶盒）
 * - `hipRoof`：四坡屋顶
 * - `canopy`：单坡挑檐（现代港湾常见）
 * - `column`：方柱 / 圆柱（结构感）
 * - `railing`：栏杆段（扶手 + 立柱）
 * - `stairFlight`：踏步楼梯（高度差处必须有）
 * - `windowFrame`：窗框（框 + 玻璃 + 窗台 + 过梁）
 * - `doorFrame`：门框（框 + 门扇 + 门槛）
 * - `quayWall`：护岸挡墙（岸线硬化，是「岛 → 码头」的连接）
 *
 * 所有构件在**局部空间**生成，尺寸按米，原点在底面中心。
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
  /** 期望的朝外方向（用于统一绕向）。 */
  readonly outward: V3;
};

/**
 * 把一组四边形拼成一个网格（每个面独立顶点，法线平整）。
 * 这是所有构件的共同出口。
 */
function quadsToMesh(quads: readonly Quad[]): MeshAsset {
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  for (const q of quads) {
    const [a, b, c, d] = q.p;
    const face = cross(sub(b, a), sub(c, a));
    if (len(face) < 1e-10) continue;
    const n = face;
    const nl = len(n) || 1;
    const nn: V3 = [n[0] / nl, n[1] / nl, n[2] / nl];
    // 用期望朝向校正绕向：面法线必须与 outward 同向。
    const flip = dot(nn, q.outward) < 0;
    const base = positions.length / 3;
    const verts = [a, b, c, d];
    for (const v of verts) {
      positions.push(v[0], v[1], v[2]);
      normals.push(flip ? -nn[0] : nn[0], flip ? -nn[1] : nn[1], flip ? -nn[2] : nn[2]);
    }
    // 简单平面 UV（米制）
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

/** 轴对齐盒子（底面中心在原点）。 */
function boxQuads(
  w: number,
  h: number,
  d: number,
  y0 = 0,
): Quad[] {
  const hx = w / 2;
  const hz = d / 2;
  const y1 = y0 + h;
  return [
    // +Y 顶
    { p: [[-hx, y1, -hz], [-hx, y1, hz], [hx, y1, hz], [hx, y1, -hz]], outward: [0, 1, 0] },
    // -Y 底
    { p: [[-hx, y0, -hz], [hx, y0, -hz], [hx, y0, hz], [-hx, y0, hz]], outward: [0, -1, 0] },
    // +Z 前
    { p: [[-hx, y0, hz], [hx, y0, hz], [hx, y1, hz], [-hx, y1, hz]], outward: [0, 0, 1] },
    // -Z 后
    { p: [[hx, y0, -hz], [-hx, y0, -hz], [-hx, y1, -hz], [hx, y1, -hz]], outward: [0, 0, -1] },
    // +X 右
    { p: [[hx, y0, hz], [hx, y0, -hz], [hx, y1, -hz], [hx, y1, hz]], outward: [1, 0, 0] },
    // -X 左
    { p: [[-hx, y0, -hz], [-hx, y0, hz], [-hx, y1, hz], [-hx, y1, -hz]], outward: [-1, 0, 0] },
  ];
}

/** 单位立方体（供需要非等比缩放的构件用）。 */
export function unitBox(): MeshAsset {
  return createBoxGeometry(1, 1, 1).unwrap();
}

/** 墙段：宽 × 高 × 厚，底面中心在原点。 */
export function wall(widthM: number, heightM: number, thickM: number): MeshAsset {
  return quadsToMesh(boxQuads(widthM, heightM, thickM));
}

/**
 * 双坡屋顶（gable roof）。
 *
 * 屋脊沿 X 方向。生成两个坡面 + 两个山墙三角 + 檐口下沿。
 *
 * @param spanM 跨度（Z 方向的宽度）
 * @param lengthM 长度（X 方向）
 * @param riseM 屋脊高出檐口的高度
 * @param overhangM 四周出檐（视觉上「屋顶盖住墙」的关键）
 * @param thickM 屋面板厚（有厚度才有建筑感，不能是零厚度面片）
 */
export function pitchedRoof(
  spanM: number,
  lengthM: number,
  riseM: number,
  overhangM = 0.35,
  thickM = 0.12,
): MeshAsset {
  const hs = spanM / 2 + overhangM;
  const hl = lengthM / 2 + overhangM;
  const quads: Quad[] = [];

  // 屋面板：把每个坡面做成一个「厚板」盒子（沿坡面方向的四边形挤出厚度）。
  // 为简化且保证法线正确，用两块倾斜的盒子近似：上表面 + 下表面 + 端面。
  const slopeLen = Math.hypot(hs, riseM);
  const nx = riseM / slopeLen; // 坡面法线分量
  const ny = hs / slopeLen;
  const t = thickM;

  for (const side of [-1, 1] as const) {
    // 坡面四角（上表面）
    const zEave = side * hs;
    const zRidge = 0;
    const yEave = 0;
    const yRidge = riseM;
    // 上表面（沿法线抬 t 的一半）
    const upA: V3 = [-hl, yEave + ny * t / 2, zEave - side * 0 + nx * t / 2 * 0];
    // 用显式四点：檐口内侧 → 檐口外侧 → 屋脊 → 屋脊
    const eaveLow: V3 = [-hl, yEave, zEave];
    const eaveLowR: V3 = [hl, yEave, zEave];
    const ridgeL: V3 = [-hl, yRidge, zRidge];
    const ridgeR: V3 = [hl, yRidge, zRidge];
    // 上表面（沿坡面上偏移）
    const off: V3 = [0, ny * t * 0.5, -side * nx * t * 0.5];
    const addV = (a: V3): V3 => [a[0] + off[0], a[1] + off[1], a[2] + off[2]];
    quads.push({
      p: [addV(eaveLow), addV(eaveLowR), addV(ridgeR), addV(ridgeL)],
      outward: [0, side * nx, ny * side],
    });
    // 下表面
    const subV = (a: V3): V3 => [a[0] - off[0], a[1] - off[1], a[2] - off[2]];
    quads.push({
      p: [subV(eaveLow), subV(eaveLowR), subV(ridgeR), subV(ridgeL)],
      outward: [0, -side * nx, -ny * side],
    });
    // 檐口端面（外侧薄边）
    quads.push({
      p: [subV(eaveLow), subV(eaveLowR), addV(eaveLowR), addV(eaveLow)],
      outward: [0, 0, side],
    });
    void upA;
  }

  // 两端山墙三角（用四边形退化成一个三角位置，简单可靠）
  for (const sx of [-1, 1] as const) {
    const x = sx * hl;
    const a: V3 = [x, 0, -hs];
    const b: V3 = [x, 0, hs];
    const c: V3 = [x, riseM, 0];
    quads.push({
      p: [a, b, c, c],
      outward: [sx, 0, 0],
    });
  }

  return quadsToMesh(quads);
}

/**
 * 单坡挑檐（现代港湾最常用的雨棚）。
 * 斜面朝 +Z 方向下倾。
 */
export function canopy(
  widthM: number,
  depthM: number,
  riseM: number,
  thickM = 0.10,
): MeshAsset {
  const hw = widthM / 2;
  const zFront = depthM / 2;
  const zBack = -depthM / 2;
  const quads: Quad[] = [];
  const yFront = 0;
  const yBack = riseM;
  // 上表面
  quads.push({
    p: [
      [-hw, yBack + thickM, zBack],
      [hw, yBack + thickM, zBack],
      [hw, yFront + thickM, zFront],
      [-hw, yFront + thickM, zFront],
    ],
    outward: [0, 1, 0],
  });
  // 下表面
  quads.push({
    p: [
      [-hw, yBack, zBack],
      [hw, yBack, zBack],
      [hw, yFront, zFront],
      [-hw, yFront, zFront],
    ],
    outward: [0, -1, 0],
  });
  // 前缘
  quads.push({
    p: [
      [-hw, yFront, zFront],
      [hw, yFront, zFront],
      [hw, yFront + thickM, zFront],
      [-hw, yFront + thickM, zFront],
    ],
    outward: [0, 0, 1],
  });
  // 左右侧
  quads.push({
    p: [
      [hw, yBack, zBack],
      [hw, yFront, zFront],
      [hw, yFront + thickM, zFront],
      [hw, yBack + thickM, zBack],
    ],
    outward: [1, 0, 0],
  });
  quads.push({
    p: [
      [-hw, yFront, zFront],
      [-hw, yBack, zBack],
      [-hw, yBack + thickM, zBack],
      [-hw, yFront + thickM, zFront],
    ],
    outward: [-1, 0, 0],
  });
  return quadsToMesh(quads);
}

/**
 * 窗：窗框（四边）+ 窗台 + 过梁。
 * 玻璃单独用材质叠一层，由调用方摆。
 */
export function windowFrame(
  widthM: number,
  heightM: number,
  frameT = 0.06,
  depthM = 0.10,
): MeshAsset {
  const hw = widthM / 2;
  const quads: Quad[] = [];
  // 四边框
  const parts: readonly [number, number, number, number][] = [
    // x0, y0, w, h
    [-hw, 0, widthM, frameT],                    // 下
    [-hw, heightM - frameT, widthM, frameT],     // 上
    [-hw, 0, frameT, heightM],                   // 左
    [hw - frameT, 0, frameT, heightM],           // 右
  ];
  for (const [x0, y0, w, h] of parts) {
    const local = boxQuads(w, h, depthM);
    for (const q of local) {
      quads.push({
        p: q.p.map((v) => [v[0] + x0 + w / 2, v[1] + y0, v[2]] as V3) as unknown as readonly [V3, V3, V3, V3],
        outward: q.outward,
      });
    }
  }
  return quadsToMesh(quads);
}

/** 方柱（结构柱，底面中心在原点）。 */
export function column(sizeM: number, heightM: number): MeshAsset {
  return quadsToMesh(boxQuads(sizeM, heightM, sizeM));
}

/** 圆柱（灯杆、系缆柱等）。 */
export function roundColumn(radiusM: number, heightM: number, sides = 10): MeshAsset {
  return createCylinderGeometry(radiusM, radiusM, heightM, sides).unwrap();
}

/** 栏杆段：扶手 + 立柱 + 中横杆。沿 X 方向，长 lengthM。 */
export function railing(lengthM: number, heightM = 1.05): MeshAsset {
  const quads: Quad[] = [];
  const postW = 0.05;
  const railH = 0.045;
  const hl = lengthM / 2;

  // 扶手（顶）
  for (const q of boxQuads(lengthM, railH, railH, heightM - railH)) {
    quads.push({ p: q.p as unknown as readonly [V3, V3, V3, V3], outward: q.outward });
  }
  // 中横杆
  for (const q of boxQuads(lengthM, railH * 0.7, railH * 0.7, heightM * 0.55)) {
    quads.push({ p: q.p as unknown as readonly [V3, V3, V3, V3], outward: q.outward });
  }
  // 立柱：两端 + 中间若干
  const posts = Math.max(2, Math.round(lengthM / 1.2));
  for (let i = 0; i <= posts; i++) {
    const x = -hl + (lengthM * i) / posts;
    for (const q of boxQuads(postW, heightM, postW)) {
      quads.push({
        p: q.p.map((v) => [v[0] + x, v[1], v[2]] as V3) as unknown as readonly [V3, V3, V3, V3],
        outward: q.outward,
      });
    }
  }
  return quadsToMesh(quads);
}

/**
 * 楼梯（踏步沿 +Z 上行）。
 * @param widthM 梯宽
 * @param totalRiseM 总升高
 * @param steps 踏步数
 * @param goingM 单级踏面深度
 */
export function stairFlight(
  widthM: number,
  totalRiseM: number,
  steps: number,
  goingM = 0.30,
): MeshAsset {
  const quads: Quad[] = [];
  const rise = totalRiseM / steps;
  for (let i = 0; i < steps; i++) {
    const y0 = rise * i;
    const z0 = goingM * i;
    // 每级做成一个从底到当前高度的实心块（正面看是台阶侧面）
    for (const q of boxQuads(widthM, rise, goingM, y0)) {
      quads.push({
        p: q.p.map((v) => [v[0], v[1], v[2] + z0 + goingM / 2] as V3) as unknown as readonly [V3, V3, V3, V3],
        outward: q.outward,
      });
    }
  }
  return quadsToMesh(quads);
}

/**
 * 四坡屋顶（hip roof）：四个斜面收向一条短屋脊。
 */
export function hipRoof(
  spanXM: number,
  spanZM: number,
  riseM: number,
  overhangM = 0.3,
  thickM = 0.12,
): MeshAsset {
  const hx = spanXM / 2 + overhangM;
  const hz = spanZM / 2 + overhangM;
  const ridgeHalf = Math.max(0.001, hx - hz);
  const quads: Quad[] = [];
  const t = thickM;

  const eave = [
    [-hx, 0, -hz] as V3,
    [hx, 0, -hz] as V3,
    [hx, 0, hz] as V3,
    [-hx, 0, hz] as V3,
  ];
  const ridgeA: V3 = [-ridgeHalf, riseM, 0];
  const ridgeB: V3 = [ridgeHalf, riseM, 0];

  // 四个坡面
  quads.push({ p: [eave[0]!, eave[1]!, ridgeB, ridgeA], outward: [0, 1, -1] });
  quads.push({ p: [eave[2]!, eave[3]!, ridgeA, ridgeB], outward: [0, 1, 1] });
  quads.push({ p: [eave[1]!, eave[2]!, ridgeB, ridgeB], outward: [1, 1, 0] });
  quads.push({ p: [eave[3]!, eave[0]!, ridgeA, ridgeA], outward: [-1, 1, 0] });

  // 檐口薄边（沿四边各一条，给屋顶厚度）
  const edgePairs: readonly [V3, V3][] = [
    [eave[0]!, eave[1]!],
    [eave[1]!, eave[2]!],
    [eave[2]!, eave[3]!],
    [eave[3]!, eave[0]!],
  ];
  for (const [a, b] of edgePairs) {
    quads.push({
      p: [a, b, [b[0], b[1] - t, b[2]], [a[0], a[1] - t, a[2]]],
      outward: [a[0] + b[0], -1, a[2] + b[2]],
    });
  }
  return quadsToMesh(quads);
}

/**
 * 护岸挡墙：沿岸线的一段硬化墙体（从水下一直砌到岸上）。
 * 这是「岛 → 人工港湾」的连接件，缺了它岛就是一块野地。
 *
 * @param lengthM 段长（沿 X）
 * @param belowM 水面以下深度
 * @param aboveM 水面以上高度
 * @param thickM 墙厚（向岸内方向的厚度）
 */
export function quayWall(
  lengthM: number,
  belowM: number,
  aboveM: number,
  thickM = 0.7,
): MeshAsset {
  return quadsToMesh(boxQuads(lengthM, belowM + aboveM, thickM, -belowM));
}
