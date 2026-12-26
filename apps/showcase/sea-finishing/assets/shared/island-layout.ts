import { HarborReference as cfg } from './game-config.ts';

/**
 * 《纪实海岛与港口双店》程序化海岛布局（移植自 3d.html 的 getTerrainHeight / 植被散布逻辑）。
 *
 * 坐标系约定：本文件同时提供 HTML 原始坐标（海在 +Z、岛心在原点）与游戏坐标。
 * 游戏世界相对 HTML 场景绕 Y 轴旋转 180°（保持海在 -Z，与既有玩法/离岸钓点方向一致）：
 *   game = (-htmlX, y, -htmlZ)
 */

export type V2 = readonly [number, number];
export type Vec3 = readonly [number, number, number];

export const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);
/** sRGB（`#rrggbb` 或 0xrrggbb）→ 线性 RGB，与 THREE.Color 的 sRGB→linear 换算一致。 */
export function hexToLinearRgb(hex: number | string): [number, number, number] {
  let r: number, g: number, b: number;
  if (typeof hex === 'number') {
    r = (hex >> 16) & 255; g = (hex >> 8) & 255; b = hex & 255;
  } else {
    const n = parseInt(hex.replace('#', ''), 16);
    r = (n >> 16) & 255; g = (n >> 8) & 255; b = n & 255;
  }
  const conv = (c: number) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return [conv(r), conv(g), conv(b)];
}
export function smoothstep(e0: number, e1: number, x: number): number {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
}
export function hash2(x: number, z: number): number {
  const s = Math.sin(x * 127.1 + z * 311.7) * 43758.5453123;
  return s - Math.floor(s);
}
export function valueNoise(x: number, z: number): number {
  const ix = Math.floor(x), iz = Math.floor(z);
  const fx = x - ix, fz = z - iz;
  const ux = fx * fx * (3 - 2 * fx), uz = fz * fz * (3 - 2 * fz);
  const a = hash2(ix, iz), b = hash2(ix + 1, iz);
  const c = hash2(ix, iz + 1), d = hash2(ix + 1, iz + 1);
  return a + (b - a) * ux + (c - a) * uz + (a - b - c + d) * ux * uz;
}
export function fbm(x: number, z: number, oct = 4): number {
  let v = 0, amp = 0.5, freq = 1;
  for (let i = 0; i < oct; i++) {
    v += amp * valueNoise(x * freq, z * freq);
    freq *= 2.02;
    amp *= 0.5;
  }
  return v;
}
export function boxMask(x: number, z: number, xMin: number, xMax: number, zMin: number, zMax: number, feather: number): number {
  const mx = smoothstep(xMin - feather, xMin, x) * (1 - smoothstep(xMax, xMax + feather, x));
  const mz = smoothstep(zMin - feather, zMin, z) * (1 - smoothstep(zMax, zMax + feather, z));
  return mx * mz;
}

export const ROAD_SEGMENTS_HTML: readonly (readonly [V2, V2])[] = [
  [[-2.5, 7.0], [-2.5, 1.5]],
  [[-2.5, 1.5], [-9.5, -5.0]],
  [[-9.5, -5.0], [-4.0, -16.0]],
  [[-4.0, -16.0], [5.5, -26.0]],
  [[5.5, -26.0], [11.5, -39.0]],
  [[-2.5, 1.5], [10.0, 2.5]],
  [[10.0, 2.5], [22.0, 14.0]],
  [[-9.5, -5.0], [-26.0, -4.0]],
];

function distToSegment(px: number, pz: number, ax: number, az: number, bx: number, bz: number): number {
  const dx = bx - ax, dz = bz - az;
  const l2 = dx * dx + dz * dz;
  const t = l2 === 0 ? 0 : clamp(((px - ax) * dx + (pz - az) * dz) / l2, 0, 1);
  return Math.hypot(px - (ax + t * dx), pz - (az + t * dz));
}

export function getRoadMask(x: number, z: number): number {
  let minD = 999;
  for (const s of ROAD_SEGMENTS_HTML) {
    const d = distToSegment(x, z, s[0][0], s[0][1], s[1][0], s[1][1]);
    if (d < minD) minD = d;
  }
  return 1.0 - smoothstep(1.8, 3.4, minD);
}

/** HTML 坐标下的海岛地形高度函数（与 3d.html getTerrainHeight 逐行对应）。 */
export function getTerrainHeightHtml(x: number, z: number): number {
  const PLAZA_Y = cfg.plaza.height_m;
  const ang = Math.atan2(z, x);
  const r = Math.hypot(x * 0.96, z * 0.92);
  const coastMod = 56 + 9 * Math.sin(ang * 2 + 0.5) + 6 * Math.cos(ang * 3 - 0.8) + 5 * fbm(x * 0.035, z * 0.035, 3);
  const mask = 1.0 - smoothstep(coastMod * 0.58, coastMod, r);

  const nBig = fbm(x * 0.022 + 4.1, z * 0.022 - 2.3, 4);
  const nMed = fbm(x * 0.065 - 1.7, z * 0.065 + 5.2, 3);
  let h = -4.2 + mask * (7.2 + nBig * 7.8 + nMed * 1.4);

  // 北岬灯塔台地 (x=12, z=-42)
  const lhDist = Math.hypot(x - 12, z + 42);
  const lhMask = 1.0 - smoothstep(6.5, 16.0, lhDist);
  h = h * (1 - lhMask) + 12.2 * lhMask;

  // 东南沙滩港湾 (x: 19..35, z: 14..29)
  const coveMask = boxMask(x, z, 19, 35, 14, 29, 7.5);
  const coveTarget = 1.4 - smoothstep(14, 34, z) * 2.6;
  h = h * (1 - coveMask * 0.78) + coveTarget * (coveMask * 0.78);

  // 港口广场后侧的平缓草甸过渡带 (z: -16..7)
  const gentleBack = boxMask(x, z, -24, 18, -16, 7.2, 8.0);
  const backSlopeY = PLAZA_Y + 1.15 + clamp((7.0 - z) * 0.145, 0, 4.4) + (nMed - 0.5) * 0.65;
  h = h * (1 - gentleBack * 0.82) + backSlopeY * (gentleBack * 0.82);

  // 港口平地 (y = PLAZA_Y, x: -20.2..15.2, z: 7..23)
  const plazaMask = boxMask(x, z, -20.2, 15.2, 7.0, 23.0, 2.2);
  h = h * (1 - plazaMask) + PLAZA_Y * plazaMask;

  // 南侧港池 (y = -3.5)
  const basinMask = boxMask(x, z, -24, 19, 24.4, 58, 3.2);
  h = h * (1 - basinMask) + -3.5 * basinMask;

  // 港池羽化（z 21.2..24.4）会把广场前缘削到海面以下，在海堤与广场之间露出水缝；
  // 这里在港池之后再压平一次广场，让广场平地面一直铺到海堤脚下。
  h = h * (1 - plazaMask) + PLAZA_Y * plazaMask;

  // The outer shelf follows a gently irregular coastline and descends into deep water offshore.
  // Its depth contours reach fully deep water before the rectangular depth map ends.
  const shelf = cfg.terrain.ground.continental_shelf;
  const [rampStart, rampEnd] = shelf.depth_ramp_m as [number, number];
  const contour = r > rampStart - shelf.contour_warp_m && r < rampEnd + shelf.contour_warp_m
    ? (fbm(x * shelf.contour_noise_scale_per_m, z * shelf.contour_noise_scale_per_m, 3) - 0.45) * shelf.contour_warp_m : 0;
  h -= smoothstep(rampStart, rampEnd, r + contour) * shelf.depth_drop_m;

  // 栈桥靠泊浅滩（game 7.7,-29.9 ↔ html -7.7,29.9）：泊位水深约 1.8m，近岸涌浪自然衰减、船体甲板稳高于波面
  const berthMask = 1 - smoothstep(2.5, 8.0, Math.hypot(x + 7.7, z - 29.9));
  h = h * (1 - berthMask * 0.85) + -1.35 * (berthMask * 0.85);

  // 蜿蜒碎石路上方草甸微削平
  const road = getRoadMask(x, z);
  if (road > 0.05 && z < 7.2 && h > 1.8) {
    h = h - road * 0.15;
  }
  return h;
}

/** 游戏坐标（绕 Y 旋转 180°）下的地形高度。 */
export function groundHeightGame(x: number, z: number): number {
  return getTerrainHeightHtml(-x, -z);
}

/** The inner island and coarser outer seabed share their grid edges. */
export function groundMeshCoordinates(): Float32Array {
  const ground = cfg.terrain.ground;
  const mid = ground.mesh_half_extent_m;
  const innerStep = 2 * mid / ground.mesh_segments;
  const outerStep = (ground.seabed_half_extent_m - mid) / ground.seabed_outer_segments;
  const coords: number[] = [];
  for (let i = ground.seabed_outer_segments; i > 0; i--) coords.push(-mid - i * outerStep);
  for (let i = 0; i <= ground.mesh_segments; i++) coords.push(-mid + i * innerStep);
  for (let i = 1; i <= ground.seabed_outer_segments; i++) coords.push(mid + i * outerStep);
  return Float32Array.from(coords);
}

export function roadMaskGame(x: number, z: number): number {
  return getRoadMask(-x, -z);
}

function isClearForVegHtml(x: number, z: number, allowRoadEdge = false): boolean {
  if (x > -22.2 && x < 17.2 && z > 5.8 && z < 56) return false; // 港口广场/海堤/港池
  if (Math.hypot(x - 12, z + 42) < 6.8) return false; // 灯塔基座
  if (x > 19 && x < 36 && z > 14 && z < 30) return false; // 沙滩港湾
  const rm = getRoadMask(x, z);
  if (allowRoadEdge ? rm > 0.45 : rm > 0.14) return false;
  return true;
}

export type IslandPine = { x: number; y: number; z: number; s: number; ry: number };
export type IslandGroundPlant = { x: number; y: number; z: number; s: number; ry: number; c: number };
export type IslandBoulder = { x: number; y: number; z: number; s: number; ry: number };

export type IslandVegetationPlan = {
  readonly pines: readonly IslandPine[];
  readonly grass: readonly IslandGroundPlant[];
  readonly shrubs: readonly IslandGroundPlant[];
  readonly boulders: readonly IslandBoulder[];
};

/** 与 3d.html 相同的确定性植被/礁石散布（输出为游戏坐标）。 */
export function islandVegetationPlan(): IslandVegetationPlan {
  const v = cfg.vegetation as typeof cfg.vegetation & {
    pine_count?: number;
    grass_count?: number;
    shrub_count?: number;
    boulder_count?: number;
    grass_colors?: readonly string[];
  };
  const pineCount = v.pine_count ?? 205;
  const grassCount = v.grass_count ?? 4500;
  const shrubCount = v.shrub_count ?? 900;
  const boulderCount = v.boulder_count ?? 300;
  const gy = (xh: number, zh: number) => getTerrainHeightHtml(xh, zh);

  // 8A. 海岸松树
  const pines: IslandPine[] = [];
  for (let i = 0; i < 760 && pines.length < pineCount; i++) {
    const x = (hash2(i, 1.3) - 0.5) * 130;
    const z = (hash2(i, 7.9) - 0.5) * 130;
    if (!isClearForVegHtml(x, z, false)) continue;
    const y = gy(x, z);
    if (y < 2.2 || y > 15.5) continue;
    if (Math.hypot(gy(x + 1.2, z) - y, gy(x, z + 1.2) - y) > 0.85) continue;
    pines.push({ x: -x, y, z: -z, s: 0.75 + hash2(i, 3.7) * 1.1, ry: hash2(i, 5.1) * 6.28 });
  }

  // 8B. 高密度 3D 草丛
  const GRASS_COLORS_FALLBACK = [0x6e8446, 0x5c723a, 0x7e9052, 0x8e8a54, 0x4e6432];
  const GRASS_COLORS = Array.isArray(v.grass_colors) && v.grass_colors.length > 0
    ? v.grass_colors.map((h) => parseInt(String(h).replace('#', ''), 16))
    : GRASS_COLORS_FALLBACK;
  const grass: IslandGroundPlant[] = [];
  for (let i = 0; i < 12000 && grass.length < grassCount; i++) {
    const x = (hash2(i, 11.7) - 0.5) * 134;
    const z = (hash2(i, 23.1) - 0.5) * 134;
    if (!isClearForVegHtml(x, z, true)) continue;
    const y = gy(x, z);
    if (y < 1.95 || y > 15.6) continue;
    if (Math.hypot(gy(x + 0.8, z) - y, gy(x, z + 0.8) - y) > 0.72) continue;
    grass.push({
      x: -x, y, z: -z,
      s: 0.72 + hash2(i, 31.4) * 0.85,
      ry: hash2(i, 41.2) * 6.28,
      c: GRASS_COLORS[Math.floor(hash2(i, 51.9) * GRASS_COLORS.length)]!,
    });
  }

  // 8C. 蕨类/低矮灌木
  const shrubs: IslandGroundPlant[] = [];
  pines.forEach((p, idx) => {
    // p 已是游戏坐标，先转回 HTML 坐标判断清除区
    const pxh = -p.x, pzh = -p.z;
    for (let k = 0; k < 2; k++) {
      const a = hash2(idx * 5 + k, 2.3) * 6.28, d = 1.0 + hash2(idx * 5 + k, 8.1) * 2.4;
      const sx = pxh + Math.cos(a) * d, sz = pzh + Math.sin(a) * d;
      if (!isClearForVegHtml(sx, sz, true)) continue;
      const sy = gy(sx, sz);
      if (sy > 2.0) shrubs.push({ x: -sx, y: sy, z: -sz, s: 0.65 + hash2(idx, k) * 0.65, ry: a, c: 0 });
    }
  });
  for (let i = 0; i < 1800 && shrubs.length < shrubCount; i++) {
    const x = (hash2(i, 91.4) - 0.5) * 128;
    const z = (hash2(i, 103.7) - 0.5) * 128;
    if (!isClearForVegHtml(x, z, true)) continue;
    const y = gy(x, z);
    if (y < 2.0 || y > 14.8) continue;
    shrubs.push({ x: -x, y, z: -z, s: 0.6 + hash2(i, 111.2) * 0.8, ry: hash2(i, 117.6) * 6.28, c: 0 });
  }

  // 8D. 海岸巨石 / 海堤抛石
  const boulders: IslandBoulder[] = [];
  for (let x = -20; x <= 15; x += 2.2) {
    if (x > -5.5 && x < 0.5) continue; // 码头入口保持通畅
    boulders.push({
      x: -(x + (hash2(x, 3) - 0.5)),
      y: 0.15,
      z: -(23.8 + hash2(x, 7) * 0.7),
      s: 0.55 + hash2(x, 9) * 0.45,
      ry: x,
    });
  }
  for (let i = 0; i < 700 && boulders.length < boulderCount; i++) {
    const x = (hash2(i, 12.1) - 0.5) * 136;
    const z = (hash2(i, 19.4) - 0.5) * 136;
    if (x > -22 && x < 17 && z > 6 && z < 50) continue;
    const y = gy(x, z);
    if (y < -0.5 || y > 14.5) continue;
    boulders.push({ x: -x, y, z: -z, s: 0.35 + hash2(i, 21.3) * 1.15, ry: hash2(i, 25.1) * 6.28 });
  }

  return { pines, grass, shrubs, boulders };
}
