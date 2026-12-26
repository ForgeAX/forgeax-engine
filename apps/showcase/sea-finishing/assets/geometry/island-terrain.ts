import { meshFromInterleaved } from '@forgeax/engine/geometry';
import type { MeshAsset } from '@forgeax/engine/types';

/**
 * 程序化岛屿地形（策划 §18「程序化资产主美术路」）。
 *
 * 为什么要有岛：港湾不能是一块浮在水上的板子。真实小渔港的结构是
 * **陆地伸进水里 → 岸边硬化的护岸 → 护岸前沿的码头 → 建筑排在岸线上**。
 *
 * 地形形态（关键：不能是一个穹顶「土堆」）：
 * - **多峰山体**：若干高斯丘叠加，主峰偏岛后，形成有高低差的山脊线
 * - **分形噪声**：fBm 叠加中频起伏，让坡面不是光滑的数学曲面
 * - **陡缓分明**：岸线附近快速跌落（形成岩壁），内侧是平缓台地
 * - **港湾侧压平**：朝码头的一侧压成平地，建筑才有地方站
 * - **三层材质分区**：沙滩（水线附近）、草地（坡面）、岩壁（陡坡）
 *
 * 局部空间：岛心在原点，`+Y` 向上。
 */

type V3 = readonly [number, number, number];

const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a: V3, b: V3): V3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const len = (a: V3): number => Math.hypot(a[0], a[1], a[2]);

/** 岛屿尺寸与形态参数（由布局配置覆盖）。 */
export const ISLAND = {
  /** 岛屿基准半径（米）。 */
  radiusM: 34,
  /** 陆上最高点高度（米，相对水面 y=0）。 */
  peakM: 11,
  /** 岸线处的地面高度（略高于水面，形成沙滩带）。 */
  shoreM: 0.5,
  /** 放射向环数（半径细分）。 */
  rings: 30,
  /** 周向分段。 */
  segments: 128,
} as const;

/** 运行时可覆盖的岛屿参数（由场景布局写入，避免硬编码）。 */
let RADIUS: number = ISLAND.radiusM;
let PEAK: number = ISLAND.peakM;

/** 应用布局里的岛屿尺寸。必须在生成地形网格之前调用。 */
export function configureIsland(radiusM: number, peakM: number): void {
  RADIUS = radiusM;
  PEAK = peakM;
}

// ───────────────────────── 噪声 ─────────────────────────

/** 哈希到 [0,1)，确定性（无 Math.random，保证 cook 可复现）。 */
function hash2(i: number, j: number): number {
  const h = Math.sin(i * 127.1 + j * 311.7) * 43758.5453123;
  return h - Math.floor(h);
}

function smooth(t: number): number {
  return t * t * (3 - 2 * t);
}

/** 二维值噪声，返回 [0,1]。 */
function valueNoise(x: number, y: number): number {
  const i = Math.floor(x);
  const j = Math.floor(y);
  const fx = smooth(x - i);
  const fy = smooth(y - j);
  const a = hash2(i, j);
  const b = hash2(i + 1, j);
  const c = hash2(i, j + 1);
  const d = hash2(i + 1, j + 1);
  return (a * (1 - fx) + b * fx) * (1 - fy) + (c * (1 - fx) + d * fx) * fy;
}

/** 分形布朗运动，4 个八度，返回约 [0,1]。 */
function fbm(x: number, y: number): number {
  let sum = 0;
  let amp = 0.5;
  let freq = 1;
  for (let o = 0; o < 4; o++) {
    sum += valueNoise(x * freq, y * freq) * amp;
    amp *= 0.5;
    freq *= 2.07;
  }
  return sum;
}

/** 平滑区间映射 0→1。 */
function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0 || 1)));
  return t * t * (3 - 2 * t);
}

// ───────────────────────── 高度场 ─────────────────────────

/**
 * 海岸线半径调制：让岛不是完美的圆。
 * 返回半径倍率，只用低频项，保证地形连续。
 */
function coastRadiusScale(angle: number): number {
  return (
    1.0 +
    0.13 * Math.sin(angle * 2 + 0.7) +
    0.09 * Math.sin(angle * 5 - 1.3) +
    0.05 * Math.sin(angle * 9 + 2.1)
  );
}

/** 高斯丘：给定中心与半径、高度，返回该点的隆起量。 */
function hill(x: number, z: number, cx: number, cz: number, radiusM: number, heightM: number): number {
  const dx = x - cx;
  const dz = z - cz;
  const d2 = (dx * dx + dz * dz) / (radiusM * radiusM);
  // 带一点各向异性：沿 X 拉长，山脊才有方向感
  return heightM * Math.exp(-d2 * 1.0);
}

/**
 * 地形高度场。
 *
 * @param x 岛屿局部 X（米）
 * @param z 岛屿局部 Z（米）
 * @returns 高度 y（米，水面为 0）
 */
export function islandHeightAt(x: number, z: number): number {
  const r = Math.hypot(x, z);
  const angle = Math.atan2(z, x);
  // 归一化半径：1.0 落在岸线上。
  const rr = r / (RADIUS * coastRadiusScale(angle));

  if (rr >= 1.0) {
    // 岸外：海床缓降，到 2 倍半径处约 -5 m。
    const t = Math.min(1, rr - 1.0);
    return ISLAND.shoreM - t * 5.2 - t * t * 1.5;
  }

  // ── 多峰山体：主峰居中偏内陆，次峰环绕，形成有起伏的山脊。 ──
  // 注意山丘半径要小于岛半径（34 m），否则峰心落在岛外，岛心反而在水下。
  let relief = 0;
  relief += hill(x, z, 0, 8, 9.0, 1.35);
  relief += hill(x, z, -11, 15, 6.5, 1.00);
  relief += hill(x, z, 12, 16, 7.0, 1.10);
  relief += hill(x, z, 0, 22, 6.0, 0.80);
  relief += hill(x, z, -9, -2, 5.0, 0.55);
  relief += hill(x, z, 10, -1, 5.0, 0.50);

  // ── 中频起伏（fBm）：让坡面有真实的凹凸，而不是光滑数学曲面 ──
  const detail = (fbm(x * 0.055 + 11.3, z * 0.055 - 4.7) - 0.5) * 2.6;
  // 高频细节：只在地形上，靠水线处衰减，避免沙滩破碎
  const micro = (fbm(x * 0.19 - 3.1, z * 0.19 + 8.2) - 0.5) * 0.7;

  // ── 港湾侧压平：朝 -Z 的一侧压成平地，建筑和平台才有落脚处 ──
  const harborFlatten = smoothstep(-34, -14, z);

  // ── 岸线收口：只在最外圈把高度拉向 shoreM（形成沙滩过渡带），
  // 岛内不再额外衰减 —— 山体形状完全由上面的多峰叠加决定。 ──
  const shoreBlend = smoothstep(1.0, 0.9, rr);

  const rawRelief = relief * (PEAK - ISLAND.shoreM) * (0.20 + 0.80 * harborFlatten);
  const rawDetail = detail + micro;

  // 先算岛内原始高度，再按 shoreBlend 混到岸线高度。
  const inner = ISLAND.shoreM + rawRelief + rawDetail;
  const height = ISLAND.shoreM + (inner - ISLAND.shoreM) * shoreBlend;

  return height;
}

/** 某处的地形法线（用高度场差分求）。 */
function islandNormalAt(x: number, z: number, eps = 0.5): V3 {
  const hx = islandHeightAt(x + eps, z) - islandHeightAt(x - eps, z);
  const hz = islandHeightAt(x, z + eps) - islandHeightAt(x, z - eps);
  const n: V3 = [-hx, 2 * eps, -hz];
  const l = len(n) || 1;
  return [n[0] / l, n[1] / l, n[2] / l];
}

// ───────────────────────── 网格化 ─────────────────────────

/** 地形材质分区。 */
export type TerrainZone = 'sand' | 'grass' | 'rock';

type TerrainMesh = {
  readonly positions: Float32Array;
  readonly normals: Float32Array;
  readonly uvs: Float32Array;
  readonly indices: number[];
};

/**
 * 一个三角形属于哪个材质分区。
 *
 * 边界用噪声扰动：如果按纯高度/坡度硬切，沙滩与草地的交界会是一条
 * 极其规整的等高线（一眼看出是程序生成）。加一层低频噪声偏移阈值后，
 * 边界自然交错，接近真实海岸。
 */
function zoneOfTriangle(cy: number, ny: number, x: number, z: number): TerrainZone {
  // 边界噪声：同一位置用两个不同频率的 fbm，得到不规则但连续的边界。
  const nSand = (fbm(x * 0.09 + 31.7, z * 0.09 - 17.2) - 0.5) * 1.1;
  const nRock = (fbm(x * 0.11 - 8.4, z * 0.11 + 24.9) - 0.5) * 0.20;
  // 沙滩：水线附近的低平带（边界 ±0.55 m 摆动）
  if (cy < 0.98 + nSand) return 'sand';
  // 岩壁：陡坡（坡度阈值也有噪声，避免整齐的坡线）
  if (ny < 0.70 + nRock) return 'rock';
  return 'grass';
}

/**
 * 生成某个分区的网格。
 *
 * 顶点做压缩：只保留被该分区三角形引用的顶点，避免三份网格各存一份完整顶点表。
 */
function buildTerrainZone(zone: TerrainZone): TerrainMesh {
  const { rings, segments } = ISLAND;
  const radiusM = RADIUS;
  // 半径分段用幂次让近岸更密（岸线是视觉重点）。
  // 必须从 0 开始：否则岛心会留下一个圆孔（从高处能看到「甜甜圈」）。
  const radii: number[] = [];
  for (let i = 0; i <= rings; i++) {
    const t = i / rings;
    radii.push(Math.pow(t, 1.32) * 1.98 * radiusM);
  }

  const gridPos: number[] = [];
  const gridNor: number[] = [];
  const gridUv: number[] = [];
  const vidx: number[][] = [];

  for (let ri = 0; ri <= rings; ri++) {
    const row: number[] = [];
    const r = radii[ri]!;
    for (let ai = 0; ai < segments; ai++) {
      const a = (ai / segments) * Math.PI * 2;
      const x = Math.cos(a) * r;
      const z = Math.sin(a) * r;
      const y = islandHeightAt(x, z);
      row.push(gridPos.length / 3);
      gridPos.push(x, y, z);
      const n = islandNormalAt(x, z);
      gridNor.push(n[0], n[1], n[2]);
      gridUv.push(x / 5, z / 5);
    }
    vidx.push(row);
  }

  // 收集该分区的三角形（存 grid 顶点索引）
  const tri: number[] = [];
  const emit = (a: number, b: number, c: number): void => {
    const pa: V3 = [gridPos[a * 3]!, gridPos[a * 3 + 1]!, gridPos[a * 3 + 2]!];
    const pb: V3 = [gridPos[b * 3]!, gridPos[b * 3 + 1]!, gridPos[b * 3 + 2]!];
    const pc: V3 = [gridPos[c * 3]!, gridPos[c * 3 + 1]!, gridPos[c * 3 + 2]!];
    const face = cross(sub(pb, pa), sub(pc, pa));
    if (len(face) < 1e-9) return;
    const nl = len(face);
    const ny = Math.abs(face[1] / nl);
    const cy = (pa[1] + pb[1] + pc[1]) / 3;
    const cx = (pa[0] + pb[0] + pc[0]) / 3;
    const cz = (pa[2] + pb[2] + pc[2]) / 3;
    if (zoneOfTriangle(cy, ny, cx, cz) !== zone) return;
    // 统一朝上
    if (face[1] >= 0) tri.push(a, b, c);
    else tri.push(a, c, b);
  };

  for (let ri = 0; ri < rings; ri++) {
    for (let ai = 0; ai < segments; ai++) {
      const aj = (ai + 1) % segments;
      const a = vidx[ri]![ai]!;
      const b = vidx[ri]![aj]!;
      const c = vidx[ri + 1]![aj]!;
      const d = vidx[ri + 1]![ai]!;
      emit(a, b, c);
      emit(a, c, d);
    }
  }

  // 顶点压缩
  const map = new Map<number, number>();
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  for (const gi of tri) {
    let ni = map.get(gi);
    if (ni === undefined) {
      ni = positions.length / 3;
      map.set(gi, ni);
      positions.push(gridPos[gi * 3]!, gridPos[gi * 3 + 1]!, gridPos[gi * 3 + 2]!);
      normals.push(gridNor[gi * 3]!, gridNor[gi * 3 + 1]!, gridNor[gi * 3 + 2]!);
      uvs.push(gridUv[gi * 2]!, gridUv[gi * 2 + 1]!);
    }
    indices.push(ni);
  }

  return {
    positions: new Float32Array(positions),
    normals: new Float32Array(normals),
    uvs: new Float32Array(uvs),
    indices,
  };
}

function toMesh(t: TerrainMesh): MeshAsset {
  const count = t.positions.length / 3;
  const interleaved = new Float32Array(count * 8);
  for (let i = 0; i < count; i++) {
    interleaved[i * 8] = t.positions[i * 3]!;
    interleaved[i * 8 + 1] = t.positions[i * 3 + 1]!;
    interleaved[i * 8 + 2] = t.positions[i * 3 + 2]!;
    interleaved[i * 8 + 3] = t.normals[i * 3]!;
    interleaved[i * 8 + 4] = t.normals[i * 3 + 1]!;
    interleaved[i * 8 + 5] = t.normals[i * 3 + 2]!;
    interleaved[i * 8 + 6] = t.uvs[i * 2]!;
    interleaved[i * 8 + 7] = t.uvs[i * 2 + 1]!;
  }
  const indices = count > 65535 ? new Uint32Array(t.indices) : new Uint16Array(t.indices);
  return meshFromInterleaved(interleaved, indices).unwrap();
}

/** 沙滩带（水线附近的低平区）。 */
export function buildIslandSand(): MeshAsset {
  return toMesh(buildTerrainZone('sand'));
}

/** 草地（中缓坡）。 */
export function buildIslandGrass(): MeshAsset {
  return toMesh(buildTerrainZone('grass'));
}

/** 岩壁（陡坡）。 */
export function buildIslandRock(): MeshAsset {
  return toMesh(buildTerrainZone('rock'));
}

/** 海床（水下部分，让岸边不是断崖）。 */
export function buildIslandSeabed(): MeshAsset {
  const { rings, segments } = ISLAND;
  const radiusM = RADIUS;
  const radii: number[] = [];
  for (let i = 0; i <= rings; i++) {
    const t = i / rings;
    // 同样从 0 起算，避免岛心留孔。
    radii.push(Math.pow(t, 1.32) * 1.98 * radiusM);
  }
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const vidx: number[][] = [];
  for (let ri = 0; ri <= rings; ri++) {
    const row: number[] = [];
    const r = radii[ri]!;
    for (let ai = 0; ai < segments; ai++) {
      const a = (ai / segments) * Math.PI * 2;
      const x = Math.cos(a) * r;
      const z = Math.sin(a) * r;
      const y = islandHeightAt(x, z);
      row.push(positions.length / 3);
      positions.push(x, y, z);
      const n = islandNormalAt(x, z);
      normals.push(n[0], n[1], n[2]);
      uvs.push(x / 6, z / 6);
    }
    vidx.push(row);
  }
  const indices: number[] = [];
  const emit = (a: number, b: number, c: number): void => {
    const cy = (positions[a * 3 + 1]! + positions[b * 3 + 1]! + positions[c * 3 + 1]!) / 3;
    // 只保留水下部分（含一点重叠，避免与陆地之间出现缝）
    if (cy > 0.35) return;
    const pa: V3 = [positions[a * 3]!, positions[a * 3 + 1]!, positions[a * 3 + 2]!];
    const pb: V3 = [positions[b * 3]!, positions[b * 3 + 1]!, positions[b * 3 + 2]!];
    const pc: V3 = [positions[c * 3]!, positions[c * 3 + 1]!, positions[c * 3 + 2]!];
    const face = cross(sub(pb, pa), sub(pc, pa));
    if (len(face) < 1e-9) return;
    if (face[1] >= 0) indices.push(a, b, c);
    else indices.push(a, c, b);
  };
  for (let ri = 0; ri < rings; ri++) {
    for (let ai = 0; ai < segments; ai++) {
      const aj = (ai + 1) % segments;
      emit(vidx[ri]![ai]!, vidx[ri]![aj]!, vidx[ri + 1]![aj]!);
      emit(vidx[ri]![ai]!, vidx[ri + 1]![aj]!, vidx[ri + 1]![ai]!);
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

/**
 * 找某个高度上的海岸线半径（沿给定角度）。
 * 用于把护岸墙 / 建筑 / 植被摆在真实岸线上，而不是硬编码坐标。
 */
export function shoreRadiusAt(angle: number, targetY: number): number {
  let lo = 1;
  let hi = RADIUS * 2.2;
  for (let it = 0; it < 42; it++) {
    const mid = (lo + hi) / 2;
    const y = islandHeightAt(Math.cos(angle) * mid, Math.sin(angle) * mid);
    if (y > targetY) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}
