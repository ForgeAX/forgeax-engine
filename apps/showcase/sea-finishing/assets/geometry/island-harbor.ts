import { finishLamp, finishLighthouse, finishPiling, finishShop } from './harbor-trim.ts';
import { createDodecahedronGeometry } from '@forgeax/engine/geometry';
import { GameConfig, HarborReference as cfg } from '../shared/game-config.ts';
import { Batches } from './reference-mesh.ts';
import {
  getTerrainHeightHtml,
  groundHeightGame,
  groundMeshCoordinates,
  islandVegetationPlan,
  hexToLinearRgb,
  fbm,
  boxMask,
  clamp,
  smoothstep,
  getRoadMask,
} from '../shared/island-layout.ts';

type V3 = [number, number, number];
type V2 = [number, number];
export type Frame = { o: V3; m: [V3, V3, V3] };
type Building = (typeof cfg.buildings)[number];

/**
 * 《纪实海岛与港口双店》程序化海岛资产（移植自 F:/download/3d.html）：
 * - 160m×160m 海岛地形（山丘草甸、北岬灯塔台地、东南沙滩港湾、港池与港口平地）；
 * - 港口石砌海堤/挡土墙/石阶、木栈桥主臂+T 形桥头、木桩、轮胎护舷、码头灯柱；
 * - 北岬红白灯塔、东/西 cliffs 小木码头；
 * - 205 棵多层海岸松、4500 丛 3D 草丛、900 株蕨类灌木、300 块海岸巨石/抛石（alpha-cutout 程序化贴图）；
 * - 鲜鱼回收店（FISH BUYER）木屋及门前鱼箱/冰柜/分拣台/吊秤。
 * 坐标：按 HTML 原始坐标建模，输出时绕 Y 旋转 180°（game = [-htmlX, y, -htmlZ]），海位于 -Z。
 */
const ROOT: Frame = { o: [0, 0, 0], m: [[1, 0, 0], [0, 1, 0], [0, 0, 1]] };

function eulerAxes(rx: number, ry: number, rz: number): [V3, V3, V3] {
  const c1 = Math.cos(rx), s1 = Math.sin(rx);
  const c2 = Math.cos(ry), s2 = Math.sin(ry);
  const c3 = Math.cos(rz), s3 = Math.sin(rz);
  return [
    [c2 * c3, c1 * s3 + s1 * s2 * c3, s1 * s3 - c1 * s2 * c3],
    [-c2 * s3, c1 * c3 - s1 * s2 * s3, s1 * c3 + c1 * s2 * s3],
    [s2, -s1 * c2, c1 * c2],
  ];
}
export const F = (px: number, py: number, pz: number, rx = 0, ry = 0, rz = 0): Frame => ({ o: [px, py, pz], m: eulerAxes(rx, ry, rz) });
const normV = (a: V3): V3 => {
  const l = Math.hypot(a[0], a[1], a[2]) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};
const mvec = (fr: Frame, v: V3): V3 => [
  fr.m[0][0] * v[0] + fr.m[1][0] * v[1] + fr.m[2][0] * v[2],
  fr.m[0][1] * v[0] + fr.m[1][1] * v[1] + fr.m[2][1] * v[2],
  fr.m[0][2] * v[0] + fr.m[1][2] * v[1] + fr.m[2][2] * v[2],
];
const fpt = (fr: Frame, p: V3): V3 => {
  const v = mvec(fr, p);
  return [fr.o[0] + v[0], fr.o[1] + v[1], fr.o[2] + v[2]];
};
const childFrame = (parent: Frame, local: Frame): Frame => ({
  o: fpt(parent, local.o),
  m: [mvec(parent, local.m[0]), mvec(parent, local.m[1]), mvec(parent, local.m[2])],
});

export function makeEmitter(batches: Batches) {
  const P = (p: V3): V3 => [-p[0], p[1], -p[2]];
  const Rv = (v: V3): V3 => [-v[0], v[1], -v[2]];
  const sub = (a: V3, c: V3): V3 => [a[0] - c[0], a[1] - c[1], a[2] - c[2]];
  const cross = (a: V3, c: V3): V3 => [a[1] * c[2] - a[2] * c[1], a[2] * c[0] - a[0] * c[2], a[0] * c[1] - a[1] * c[0]];
  const norm = (a: V3): V3 => {
    const l = Math.hypot(a[0], a[1], a[2]) || 1;
    return [a[0] / l, a[1] / l, a[2] / l];
  };
  const pushVert = (key: string, p: V3, n: V3, u: number, v: number) => {
    batches.get(key).vertices.push(p[0], p[1], p[2], n[0], n[1], n[2], u, v);
  };

  /** 带朝向盒体（UV 以米为单位，uvMul 调整贴图平铺尺度）。 */
  const box = (key: string, size: V3, centerLocal: V3, fr: Frame = ROOT, rx = 0, ry = 0, rz = 0, uvMul = 1) => {
    const batch = batches.get(key);
    const centerW = P(fpt(fr, centerLocal));
    const le = eulerAxes(rx, ry, rz);
    const axes: [V3, V3, V3] = [Rv(mvec(fr, le[0])), Rv(mvec(fr, le[1])), Rv(mvec(fr, le[2]))];
    const half: V3 = [size[0] / 2, size[1] / 2, size[2] / 2];
    const combos: readonly (readonly [number, number])[] = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
    for (let i = 0; i < 3; i++) {
      const a = (i + 1) % 3, c = (i + 2) % 3;
      for (const sgn of [-1, 1] as const) {
        const n: V3 = [axes[i][0] * sgn, axes[i][1] * sgn, axes[i][2] * sgn];
        const base = batch.vertices.length / 8;
        for (const [sa, sc] of combos) {
          const l: V3 = [0, 0, 0];
          l[i] = sgn * half[i]!;
          l[a] = sa * half[a]!;
          l[c] = sc * half[c]!;
          const wp: V3 = [
            centerW[0] + axes[0][0] * l[0] + axes[1][0] * l[1] + axes[2][0] * l[2],
            centerW[1] + axes[0][1] * l[0] + axes[1][1] * l[1] + axes[2][1] * l[2],
            centerW[2] + axes[0][2] * l[0] + axes[1][2] * l[1] + axes[2][2] * l[2],
          ];
          let u: number, v: number;
          if (i === 1) { u = l[0]; v = l[2]; }
          else if (i === 2) { u = l[0]; v = l[1]; }
          else { u = l[2]; v = l[1]; }
          pushVert(key, wp, n, u * uvMul, v * uvMul);
        }
        batch.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
      }
    }
  };

  const plane = (key: string, halfW: number, halfH: number, centerLocal: V3, fr: Frame = ROOT, uv: readonly [number, number, number, number] = [0, 0, 1, 1]) => {
    const batch = batches.get(key);
    const corners: V3[] = [
      P(fpt(fr, [centerLocal[0] - halfW, centerLocal[1] + halfH, centerLocal[2]])),
      P(fpt(fr, [centerLocal[0] + halfW, centerLocal[1] + halfH, centerLocal[2]])),
      P(fpt(fr, [centerLocal[0] + halfW, centerLocal[1] - halfH, centerLocal[2]])),
      P(fpt(fr, [centerLocal[0] - halfW, centerLocal[1] - halfH, centerLocal[2]])),
    ];
    const e1 = sub(corners[1]!, corners[0]!);
    const e2 = sub(corners[3]!, corners[0]!);
    const n = norm(cross(e2, e1));
    const uvs: V2[] = [[uv[0], uv[1]], [uv[2], uv[1]], [uv[2], uv[3]], [uv[0], uv[3]]];
    const base = batch.vertices.length / 8;
    for (let i = 0; i < 4; i++) pushVert(key, corners[i]!, n, uvs[i]![0], uvs[i]![1]);
    batch.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  };

  /** 圆柱/圆台（局部点到局部点，可带 Frame）。 */
  const cyl = (key: string, aLocal: V3, bLocal: V3, r0: number, r1: number, fr: Frame = ROOT, sides = 12) => {
    const A = P(fpt(fr, aLocal)), B = P(fpt(fr, bLocal));
    batches.get(key).tube(A, B, r0, r1, sides);
  };

  const ell = (key: string, radii: V3, centerLocal: V3, fr: Frame = ROOT, segs = 14, rings = 10, thetaStart = 0, thetaLen = Math.PI) => {
    const batch = batches.get(key);
    const centerW = P(fpt(fr, centerLocal));
    const la: [V3, V3, V3] = [Rv(mvec(fr, [1, 0, 0])), Rv(mvec(fr, [0, 1, 0])), Rv(mvec(fr, [0, 0, 1]))];
    const base = batch.vertices.length / 8;
    for (let j = 0; j <= rings; j++) {
      const theta = thetaStart + (j / rings) * thetaLen;
      const st = Math.sin(theta), ct = Math.cos(theta);
      for (let i = 0; i <= segs; i++) {
        const phi = (i / segs) * Math.PI * 2;
        const ux = st * Math.cos(phi), uy = ct, uz = st * Math.sin(phi);
        const px = radii[0] * ux, py = radii[1] * uy, pz = radii[2] * uz;
        const wp: V3 = [
          centerW[0] + la[0][0] * px + la[1][0] * py + la[2][0] * pz,
          centerW[1] + la[0][1] * px + la[1][1] * py + la[2][1] * pz,
          centerW[2] + la[0][2] * px + la[1][2] * py + la[2][2] * pz,
        ];
        const nl = norm([ux / radii[0], uy / radii[1], uz / radii[2]]);
        const wn: V3 = [
          la[0][0] * nl[0] + la[1][0] * nl[1] + la[2][0] * nl[2],
          la[0][1] * nl[0] + la[1][1] * nl[1] + la[2][1] * nl[2],
          la[0][2] * nl[0] + la[1][2] * nl[1] + la[2][2] * nl[2],
        ];
        pushVert(key, wp, norm(wn), i / segs, j / rings);
      }
    }
    for (let j = 0; j < rings; j++) {
      for (let i = 0; i < segs; i++) {
        const a = base + j * (segs + 1) + i;
        const b2 = a + 1;
        const c2 = a + segs + 1;
        const d2 = c2 + 1;
        batch.indices.push(a, b2, c2, b2, d2, c2);
      }
    }
  };

  const torus = (key: string, R: number, tubeR: number, centerLocal: V3, fr: Frame = ROOT, rx = 0, ry = 0, rz = 0, arcStart = 0, arcLen = Math.PI * 2, segR = 16, segT = 8) => {
    const batch = batches.get(key);
    const centerW = P(fpt(fr, centerLocal));
    const le = eulerAxes(rx, ry, rz);
    const la: [V3, V3, V3] = [Rv(mvec(fr, le[0])), Rv(mvec(fr, le[1])), Rv(mvec(fr, le[2]))];
    const base = batch.vertices.length / 8;
    for (let i = 0; i <= segR; i++) {
      const u = arcStart + (i / segR) * arcLen;
      const cu = Math.cos(u), su = Math.sin(u);
      for (let j = 0; j <= segT; j++) {
        const v = (j / segT) * Math.PI * 2;
        const cv = Math.cos(v), sv = Math.sin(v);
        const rr = R + tubeR * cv;
        const lx = rr * cu, ly = rr * su, lz = tubeR * sv;
        const wp: V3 = [
          centerW[0] + la[0][0] * lx + la[1][0] * ly + la[2][0] * lz,
          centerW[1] + la[0][1] * lx + la[1][1] * ly + la[2][1] * lz,
          centerW[2] + la[0][2] * lx + la[1][2] * ly + la[2][2] * lz,
        ];
        const nlx = cv * cu, nly = cv * su, nlz = sv;
        const wn: V3 = [
          la[0][0] * nlx + la[1][0] * nly + la[2][0] * nlz,
          la[0][1] * nlx + la[1][1] * nly + la[2][1] * nlz,
          la[0][2] * nlx + la[1][2] * nly + la[2][2] * nlz,
        ];
        pushVert(key, wp, norm(wn), i / segR, j / segT);
      }
    }
    for (let i = 0; i < segR; i++) {
      for (let j = 0; j < segT; j++) {
        const a = base + i * (segT + 1) + j;
        const b2 = a + 1;
        const c2 = a + segT + 1;
        const d2 = c2 + 1;
        batch.indices.push(a, c2, b2, b2, c2, d2);
      }
    }
  };

  const triF = (key: string, pa: V3, pb: V3, pc: V3, fr: Frame = ROOT, uvs?: [V2, V2, V2]) => {
    const batch = batches.get(key);
    const A = P(fpt(fr, pa)), B = P(fpt(fr, pb)), C = P(fpt(fr, pc));
    const n = norm(cross(sub(B, A), sub(C, A)));
    const base = batch.vertices.length / 8;
    const uvA = uvs?.[0] ?? [pa[0], pa[1]];
    const uvB = uvs?.[1] ?? [pb[0], pb[1]];
    const uvC = uvs?.[2] ?? [pc[0], pc[1]];
    pushVert(key, A, n, uvA[0], uvA[1]);
    pushVert(key, B, n, uvB[0], uvB[1]);
    pushVert(key, C, n, uvC[0], uvC[1]);
    batch.indices.push(base, base + 1, base + 2);
  };

  /** 自定义 UV 四边形（TL,TR,BR,BL 顺序，与 plane 一致）。 */
  const quadF = (key: string, corners: readonly [V3, V3, V3, V3], uvs: readonly [V2, V2, V2, V2], fr: Frame = ROOT) => {
    const batch = batches.get(key);
    const pts = corners.map((p) => P(fpt(fr, p))) as [V3, V3, V3, V3];
    const n = norm(cross(sub(pts[3], pts[0]), sub(pts[1], pts[0])));
    const base = batch.vertices.length / 8;
    for (let i = 0; i < 4; i++) pushVert(key, pts[i], n, uvs[i]![0], uvs[i]![1]);
    batch.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  };

  /** BoxGeometry 风格面 UV 盒体：每个面 0..1 后乘 (uRep, vRep)，对应 THREE.Texture.repeat。 */
  const boxUV = (key: string, size: V3, centerLocal: V3, fr: Frame = ROOT, rx = 0, ry = 0, rz = 0, uRep = 1, vRep = 1) => {
    const batch = batches.get(key);
    const centerW = P(fpt(fr, centerLocal));
    const le = eulerAxes(rx, ry, rz);
    const axes: [V3, V3, V3] = [Rv(mvec(fr, le[0])), Rv(mvec(fr, le[1])), Rv(mvec(fr, le[2]))];
    const half: V3 = [size[0] / 2, size[1] / 2, size[2] / 2];
    const combos: readonly (readonly [number, number])[] = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
    for (let i = 0; i < 3; i++) {
      const a = (i + 1) % 3, c = (i + 2) % 3;
      for (const sgn of [-1, 1] as const) {
        const n: V3 = [axes[i][0] * sgn, axes[i][1] * sgn, axes[i][2] * sgn];
        const base = batch.vertices.length / 8;
        for (const [sa, sc] of combos) {
          const l: V3 = [0, 0, 0];
          l[i] = sgn * half[i]!;
          l[a] = sa * half[a]!;
          l[c] = sc * half[c]!;
          const wp: V3 = [
            centerW[0] + axes[0][0] * l[0] + axes[1][0] * l[1] + axes[2][0] * l[2],
            centerW[1] + axes[0][1] * l[0] + axes[1][1] * l[1] + axes[2][1] * l[2],
            centerW[2] + axes[0][2] * l[0] + axes[1][2] * l[1] + axes[2][2] * l[2],
          ];
          let u: number, v: number;
          if (i === 1) { u = (l[0] / Math.max(1e-6, half[0]) + 1) * 0.5; v = (l[2] / Math.max(1e-6, half[2]) + 1) * 0.5; }
          else if (i === 2) { u = (l[0] / Math.max(1e-6, half[0]) + 1) * 0.5; v = (1 - l[1] / Math.max(1e-6, half[1])) * 0.5; }
          else { u = (l[2] / Math.max(1e-6, half[2]) + 1) * 0.5; v = (1 - l[1] / Math.max(1e-6, half[1])) * 0.5; }
          pushVert(key, wp, n, u * uRep, v * vRep);
        }
        batch.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
      }
    }
  };

  /** 局部 XY 平面圆盘（朝向局部 +Z），UV 按内接圆映射（用于表盘贴图）。 */
  const discF = (key: string, radius: number, centerLocal: V3, fr: Frame = ROOT, segs = 24) => {
    const batch = batches.get(key);
    const centerW = P(fpt(fr, centerLocal));
    const la: [V3, V3, V3] = [Rv(mvec(fr, [1, 0, 0])), Rv(mvec(fr, [0, 1, 0])), Rv(mvec(fr, [0, 0, 1]))];
    const n: V3 = norm(la[2]);
    const base = batch.vertices.length / 8;
    pushVert(key, centerW, n, 0.5, 0.5);
    for (let i = 0; i <= segs; i++) {
      const a = (i / segs) * Math.PI * 2;
      const lx = Math.cos(a) * radius, ly = Math.sin(a) * radius;
      const wp: V3 = [
        centerW[0] + la[0][0] * lx + la[1][0] * ly,
        centerW[1] + la[0][1] * lx + la[1][1] * ly,
        centerW[2] + la[0][2] * lx + la[1][2] * ly,
      ];
      pushVert(key, wp, n, 0.5 + Math.cos(a) * 0.5, 0.5 - Math.sin(a) * 0.5);
    }
    for (let i = 0; i < segs; i++) batch.indices.push(base, base + 1 + i, base + 2 + i);
  };

  return { P, Rv, sub, cross, norm, pushVert, box, boxUV, plane, cyl, ell, torus, triF, quadF, discF };
}

// ════════════════════════════ 1) 地形 / 广场 / 道路 ════════════════════════════
function appendTerrain(batches: Batches): void {
  const terrain = batches.get('ground');
  const groundCfg = cfg.terrain.ground;
  const pal: Record<string, string> = groundCfg.palette;
  const lin = (key: string, fallback: string): V3 => hexToLinearRgb(pal[key] ?? fallback);
  const cDeep = lin('deep', '#4b5854');
  const cSand = lin('sand', '#c8b590');
  const cUnderwaterSand = hexToLinearRgb(groundCfg.underwater_sand_color);
  const [sandFullDepth, sandFadeDepth] = groundCfg.underwater_sand_depth_range as [number, number];
  const [sandMinNormal, sandFullNormal] = groundCfg.underwater_sand_normal_range as [number, number];
  const cWetRock = lin('wet_rock', '#434845');
  const cCliff = lin('cliff', '#616460');
  const cGrass = lin('grass', '#4e6638');
  const cMoss = lin('moss', '#374a29');
  const cPineFloor = lin('pine_floor', '#443b2a');
  const cRoad = lin('road', '#8a7558');
  const cGravel = lin('gravel', '#7e786e');
  const repeat = groundCfg.texture_repeat;

  const min = -groundCfg.mesh_half_extent_m, max = groundCfg.mesh_half_extent_m;
  // 保留岛屿原有精度，并令海底网格延续至深水区。边界共享同一条网格线，避免透明水面下出现断层。
  const xs = groundMeshCoordinates();
  const n = xs.length;
  const seg = n - 1;
  const height = new Float32Array(n * n);
  const normal: V3[] = new Array(n * n);
  const eps = 0.8;
  for (let j = 0; j < n; j++) {
    const z = xs[j]!;
    for (let i = 0; i < n; i++) {
      const x = xs[i]!;
      const y = groundHeightGame(x, z);
      height[j * n + i] = y;
      const nx = groundHeightGame(x - eps, z) - groundHeightGame(x + eps, z);
      const nz = groundHeightGame(x, z - eps) - groundHeightGame(x, z + eps);
      const len = Math.hypot(nx, 2 * eps, nz) || 1;
      normal[j * n + i] = [nx / len, (2 * eps) / len, nz / len];
    }
  }
  // 3d.html 逐顶点地形调色板（在 HTML 坐标下按高度/坡度/噪声/沙滩/广场/道路掩码混色）
  const colors = new Float32Array(n * n * 3);
  const mix3 = (a: V3, b: V3, t: number): V3 => [
    a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t,
  ];
  for (let j = 0; j < n; j++) {
    const z = xs[j]!;
    for (let i = 0; i < n; i++) {
      const x = xs[i]!;
      const hx = -x, hz = -z;
      const idx = j * n + i;
      const y = height[idx]!;
      const ny = normal[idx]![1];
      const nn = fbm(hx * 0.07, hz * 0.07, 2);
      const sandMask = boxMask(hx, hz, 19, 36, 14, 30, 7.5);
      const plazaMask = boxMask(hx, hz, -20.2, 15.2, 7.0, 23.0, 1.8);
      let c: V3;
      if (y < 0.15) {
        const depth = Math.max(0, -y);
        const shelf = (1 - smoothstep(sandFullDepth, sandFadeDepth, depth)) * smoothstep(sandMinNormal, sandFullNormal, ny);
        const sandVariation = 1 + (nn - 0.5) * groundCfg.underwater_sand_variation;
        // 阳光穿过水层后红光先被吸收，浅沙仍有温暖色泽，水深增加时自然转向青绿。
        const scatter = 1 - Math.exp(-depth * groundCfg.underwater_sand_scatter_rate);
        const seabed = cUnderwaterSand.map((channel, index) =>
          channel * sandVariation * Math.exp(-depth * cfg.water.shallowAbsorption[index]!)
          + groundCfg.underwater_sand_scatter_tint[index]! * scatter) as V3;
        c = mix3(mix3(cDeep, cSand, sandMask * 0.65), seabed, shelf);
      } else if (plazaMask > 0.2) {
        c = mix3(cGravel, cRoad, nn * 0.3);
      } else if (y < 1.8 && sandMask > 0.25 && ny > 0.82) {
        c = mix3(cWetRock, cSand, smoothstep(0.15, 0.95, y) * sandMask);
      } else {
        c = mix3(cGrass, cMoss, smoothstep(0.32, 0.72, nn));
        if (y > 4.2 && nn > 0.56) c = mix3(c, cPineFloor, (nn - 0.56) * 1.1);
        const road = getRoadMask(hx, hz);
        if (road > 0.02 && y > 1.2) c = mix3(c, cRoad, road * 0.85);
        c = mix3(c, cCliff, clamp(1.0 - smoothstep(0.68, 0.88, ny), 0, 1));
        if (y < 1.25) c = mix3(c, cWetRock, 1.0 - smoothstep(0.15, 1.25, y));
      }
      colors[idx * 3] = c[0];
      colors[idx * 3 + 1] = c[1];
      colors[idx * 3 + 2] = c[2];
    }
  }
  // Both the world and WaterInfo use this mesh. Adjacent cells share the same
  // positions, normals, UVs and colors, so each grid point needs one vertex.
  const firstVertex = terrain.vertices.length / 8;
  for (let j = 0; j < n; j++) {
    const z = xs[j]!;
    const v = ((z - min) / (max - min)) * repeat;
    for (let i = 0; i < n; i++) {
      const idx = j * n + i;
      const x = xs[i]!;
      const nn = normal[idx]!;
      const u = ((x - min) / (max - min)) * repeat;
      terrain.vertices.push(x, height[idx]!, z, nn[0], nn[1], nn[2], u, v);
      terrain.colors.push(colors[idx * 3]!, colors[idx * 3 + 1]!, colors[idx * 3 + 2]!);
    }
  }
  for (let j = 0; j < seg; j++) {
    for (let i = 0; i < seg; i++) {
      const base = firstVertex + j * n + i;
      terrain.indices.push(base, base + n, base + n + 1, base, base + n + 1, base + 1);
    }
  }
}


// ════════════════════════════ 2) 海堤 / 栈桥 / 灯塔 / 码头 ════════════════════════════
function appendMainPierDeck(e: ReturnType<typeof makeEmitter>): void {
  const { island, pier } = GameConfig.harborLayout;
  // 统一使用港口布局，按原 HTML 坐标生成，在 emitter 中转换回游戏坐标。
  const cx = -island.center[0]!;
  const root = -pier.root_z;
  const far = root + pier.main_length_m;
  const joint = far - pier.cross_width_m;
  const left = cx - pier.main_width_m / 2;
  const right = cx + pier.main_width_m / 2;
  const wingLeft = cx - pier.cross_length_m / 2;
  const wingRight = cx + pier.cross_length_m / 2;
  const top = pier.deck_y + pier.deck_surface_offset_m;
  const bottom = top - pier.deck_thickness_m;
  const uvScale = pier.deck_uv_scale;
  const uvOriginZ = root + pier.main_length_m / 2;
  const quad = (points: [V3, V3, V3, V3], uv: [V2, V2, V2, V2]): void => {
    e.triF('bc_deck', points[0], points[1], points[2], ROOT, [uv[0], uv[1], uv[2]]);
    e.triF('bc_deck', points[0], points[2], points[3], ROOT, [uv[0], uv[2], uv[3]]);
  };
  const surfaceUv = ([x, , z]: V3): V2 => [(x - cx) * uvScale, (z - uvOriginZ) * uvScale];

  // 将 T 形甲板切成四块不重叠的平面，所有木纹共享同一套 UV。
  // 横桥中央与主桥沿完整边相接，避免重叠面与内部接缝。
  const tiles = [
    [left, right, root, joint],
    [wingLeft, left, joint, far],
    [left, right, joint, far],
    [right, wingRight, joint, far],
  ] as const;
  for (const [x0, x1, z0, z1] of tiles) {
    const face: [V3, V3, V3, V3] = [[x0, top, z0], [x0, top, z1], [x1, top, z1], [x1, top, z0]];
    quad(face, face.map(surfaceUv) as [V2, V2, V2, V2]);
    const underside = face.map(([x, , z]): V3 => [x, bottom, z]).reverse() as [V3, V3, V3, V3];
    quad(underside, underside.map(surfaceUv) as [V2, V2, V2, V2]);
  }

  // 仅沿外轮廓封闭甲板侧面，不在主桥与横桥之间生成内部侧壁。
  const outline: V2[] = [
    [left, root], [left, joint], [wingLeft, joint], [wingLeft, far],
    [left, far], [right, far], [wingRight, far], [wingRight, joint], [right, joint], [right, root],
  ];
  for (let i = 0; i < outline.length; i++) {
    const [ax, az] = outline[i]!;
    const [bx, bz] = outline[(i + 1) % outline.length]!;
    const u = Math.hypot(bx - ax, bz - az) * uvScale;
    const v = pier.deck_thickness_m * uvScale;
    quad([[ax, bottom, az], [bx, bottom, bz], [bx, top, bz], [ax, top, az]], [[0, 0], [u, 0], [u, v], [0, v]]);
  }
}

function appendHarborEngineering(batches: Batches): void {
  const e = makeEmitter(batches);
  const gy = cfg.plaza.height_m; // 1.82
  // ── 石砌海堤 & 压顶 ──
  e.box('quay_stone', [35.6, 2.5, 0.9], [-2.5, gy - 1.25, 23.1]);
  // The thin raised front cap is separate from the seawall and rear steps so its
  // near-ground shadow participation can be configured independently.
  e.box('quay_front_cap', [35.8, 0.16, 1.05], [-2.5, gy + 0.02, 23.1]);
  e.box('quay_stone', [0.9, 2.5, 15.8], [-20.3, gy - 1.25, 15.2]);
  e.box('quay_stone', [0.9, 2.5, 15.8], [15.3, gy - 1.25, 15.2]);
  // ── 广场后方挡土墙 + 石阶 ──
  e.box('quay_stone', [15.2, 1.25, 0.65], [-12.6, gy + 0.62, 7.0]);
  e.box('quay_cap', [15.3, 0.12, 0.78], [-12.6, gy + 1.28, 7.0]);
  e.box('quay_stone', [15.2, 1.25, 0.65], [7.6, gy + 0.62, 7.0]);
  e.box('quay_cap', [15.3, 0.12, 0.78], [7.6, gy + 1.28, 7.0]);
  for (let s = 0; s < 6; s++) {
    e.box('quay_cap', [5.2, 0.2, 0.48], [-2.5, gy + 0.1 + s * 0.19, 7.8 - s * 0.44]);
  }
  // ── 主栈桥 + T 形桥头 ──
  appendMainPierDeck(e);
  // 木桩
  const pilings: readonly (readonly [number, number])[] = [
    [-4.5, 25.5], [-0.5, 25.5], [-4.5, 30.5], [-0.5, 30.5],
    [-4.5, 35.5], [-0.5, 35.5], [-8.8, 39.0], [-8.8, 41.8],
    [-4.5, 41.8], [-0.5, 41.8], [3.8, 39.0], [3.8, 41.8],
  ];
  for (const [px, pz] of pilings) {
    finishPiling(e, F(px, gy, pz));
    e.cyl('bc_dark', [px, gy - 1.9 - 2.7, pz], [px, gy - 1.9 + 2.7, pz], 0.2, 0.18, ROOT, 10);
  }
  // 轮胎护舷
  const tires: readonly (readonly [number, number])[] = [
    [-4.75, 28], [-4.75, 33], [-0.25, 28], [-0.25, 33], [-6.5, 42.2], [1.5, 42.2],
  ];
  for (const [tx, tz] of tires) {
    e.torus('bc_iron', 0.32, 0.11, [tx, gy - 0.55, tz], ROOT, 0, tz < 38 ? Math.PI / 2 : 0, 0, 0, Math.PI * 2, 14, 8);
  }
  // 码头灯柱 + 发光灯泡
  const pierLamps: readonly (readonly [number, number])[] = [[-4.4, 24.5], [-0.6, 24.5], [-8.5, 40.4], [3.5, 40.4]];
  for (const [lx, lz] of pierLamps) {
    e.cyl('bc_iron', [lx, gy, lz], [lx, gy + 3.2, lz], 0.08, 0.06, ROOT, 8);
    finishLamp(e, F(lx, gy, lz));
    e.ell('island_bulb', [0.16, 0.16, 0.16], [lx, gy + cfg.harbor_finish.lamp.lightY, lz], ROOT, 10, 8);
  }
  // ── 北岬灯塔 ──
  const lhY = getTerrainHeightHtml(12, -42);
  const lh = F(12, lhY - 0.3, -42);
  e.cyl('island_white', [0, 0, 0], [0, 13.5, 0], 2.2, 1.4, lh, 18);
  e.cyl('island_red', [0, 7.4, 0], [0, 9.8, 0], 1.78, 1.62, lh, 18);
  e.cyl('bc_iron', [0, 13.3, 0], [0, 13.7, 0], 1.65, 1.85, lh, 18);
  e.cyl('island_bulb', [0, 13.7, 0], [0, 15.5, 0], 1.1, 1.1, lh, 14);
  e.cyl('island_red', [0, 15.45, 0], [0, 16.75, 0], 1.35, 0.02, lh, 14);

  finishLighthouse(e, lh);

  // ── 两处岬角小木码头 ──
  for (const [dx, dz, rotY] of [[36.5, -10.5, 1.35], [-41.0, 1.5, -1.45]] as const) {
    const fr = F(dx, 1.25, dz, 0, rotY, 0);
    e.box('bc_deck', [2.4, 0.18, 6.2], [0, 0, 0], fr, 0, 0, 0, 0.5);
    for (const [px, pz] of [[-1.0, -2.5], [1.0, -2.5], [-1.0, 2.5], [1.0, 2.5]] as const) {
      e.cyl('bc_dark', [px, -3.4, pz], [px, 0.2, pz], 0.15, 0.14, fr, 8);
    }
  }
}

// ════════════════════════════ 3) 植被 / 巨石 ════════════════════════════
function appendVegetation(batches: Batches): void {
  const plan = islandVegetationPlan();

  // 松树（与 3d.html 逐参数一致）：树干 Cylinder(0.08, 0.24, 5.8, 7) + 6 层 Plane(3.6, 3.6) 枝叶卡片
  const bark = batches.get('bark');
  const branchBatch = batches.get('island_pine_branch');
  // Euler XYZ(rx, ry, 0) = Rx(rx) * Ry(ry)，与 THREE.Object3D.rotation（默认 XYZ）一致
  const rxRy = (rx: number, ry: number, v: V3): V3 => {
    const cy = Math.cos(ry), sy = Math.sin(ry);
    const x1 = v[0] * cy + v[2] * sy;
    const z1 = -v[0] * sy + v[2] * cy;
    const cx = Math.cos(rx), sx = Math.sin(rx);
    return [x1, v[1] * cx - z1 * sx, v[1] * sx + z1 * cx];
  };
  // PlaneGeometry(3.6, 3.6) 顶点顺序与 UV（TL, TR, BL, BR）
  const planeVerts: readonly [V3, V2][] = [
    [[-1.8, 1.8, 0], [0, 1]],
    [[1.8, 1.8, 0], [1, 1]],
    [[-1.8, -1.8, 0], [0, 0]],
    [[1.8, -1.8, 0], [1, 0]],
  ];
  const planeIdx = [0, 2, 1, 2, 3, 1];
  for (const p of plan.pines) {
    bark.tube([p.x, p.y - 0.2, p.z], [p.x, p.y - 0.2 + 5.8 * p.s, p.z], 0.24 * p.s, 0.08 * p.s, 7);
    // 还原 HTML 坐标做与源一致的旋转/平移，再整体绕 Y 旋转 180° 回游戏坐标
    const hpx = -p.x, hpz = -p.z;
    for (let l = 0; l < 6; l++) {
      const lt = l / 5;
      const cs = (1.18 - lt * 0.54) * p.s;
      const rx = 0.3 + (l % 2) * 0.14;
      const ry = p.ry + l * 1.05;
      const baseY = p.y + (2.0 + lt * 3.8) * p.s;
      const pts = planeVerts.map(([loc]) => {
        const r = rxRy(rx, ry, loc);
        return [-(hpx + r[0] * cs), baseY + r[1] * cs, -(hpz + r[2] * cs)] as V3;
      });
      const e1: V3 = [pts[2]![0] - pts[0]![0], pts[2]![1] - pts[0]![1], pts[2]![2] - pts[0]![2]];
      const e2: V3 = [pts[1]![0] - pts[0]![0], pts[1]![1] - pts[0]![1], pts[1]![2] - pts[0]![2]];
      const n = normV([
        e1[1] * e2[2] - e1[2] * e2[1],
        e1[2] * e2[0] - e1[0] * e2[2],
        e1[0] * e2[1] - e1[1] * e2[0],
      ]);
      const base = branchBatch.vertices.length / 8;
      for (let k = 0; k < 4; k++) {
        const q = pts[k]!;
        const uv = planeVerts[k]![1];
        branchBatch.vertices.push(q[0], q[1], q[2], n[0], n[1], n[2], uv[0], uv[1]);
      }
      for (const idx of planeIdx) branchBatch.indices.push(base + idx);
    }
  }

  // 草丛：3 平面交叉星形卡片（createCrossedStarGeo(0.92, 0.58, 3)）+ 逐株实例色写入顶点色
  {
    const batch = batches.get('island_grass');
    const grassW = 0.92, grassH = 0.58, planes = 3;
    plan.grass.forEach((g, idx) => {
      const sy = g.s * (0.85 + (idx % 4) * 0.08);
      const col = hexToLinearRgb(g.c);
      const cosR = Math.cos(g.ry), sinR = Math.sin(g.ry);
      for (let p = 0; p < planes; p++) {
        const a = (p / planes) * Math.PI;
        const c = Math.cos(a) * grassW * 0.5, s = Math.sin(a) * grassW * 0.5;
        const loc: readonly [number, number, number][] = [[-c, 0, -s], [c, 0, s], [c, grassH, s], [-c, grassH, -s]];
        const base = batch.vertices.length / 8;
        const uvs: readonly V2[] = [[0, 1], [1, 1], [1, 0], [0, 0]];
        for (let k = 0; k < 4; k++) {
          const lx = loc[k]![0] * g.s, ly = loc[k]![1] * sy, lz = loc[k]![2] * g.s;
          const wx = g.x + lx * cosR + lz * sinR;
          const wy = g.y - 0.05 + ly;
          const wz = g.z - lx * sinR + lz * cosR;
          batch.vertices.push(wx, wy, wz, 0, 1, 0, uvs[k]![0], uvs[k]![1]);
          batch.colors.push(col[0], col[1], col[2]);
        }
        batch.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
      }
    });
  }

  // 蕨类/灌木：3 平面交叉星形卡片（createCrossedStarGeo(1.45, 0.95, 3)）
  {
    const batch = batches.get('island_fern');
    const w = 1.45, h = 0.95, planes = 3;
    for (const sh of plan.shrubs) {
      const cosR = Math.cos(sh.ry), sinR = Math.sin(sh.ry);
      for (let p = 0; p < planes; p++) {
        const a = (p / planes) * Math.PI;
        const c = Math.cos(a) * w * 0.5, s = Math.sin(a) * w * 0.5;
        const loc: readonly [number, number, number][] = [[-c, 0, -s], [c, 0, s], [c, h, s], [-c, h, -s]];
        const base = batch.vertices.length / 8;
        const uvs: readonly V2[] = [[0, 1], [1, 1], [1, 0], [0, 0]];
        for (let k = 0; k < 4; k++) {
          const lx = loc[k]![0] * sh.s, ly = loc[k]![1] * sh.s, lz = loc[k]![2] * sh.s;
          const wx = sh.x + lx * cosR + lz * sinR;
          const wy = sh.y - 0.06 + ly;
          const wz = sh.z - lx * sinR + lz * cosR;
          batch.vertices.push(wx, wy, wz, 0, 1, 0, uvs[k]![0], uvs[k]![1]);
        }
        batch.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
      }
    }
  }

  // 海岸巨石 / 抛石：与 3d.html 一致 —— DodecahedronGeometry(1.0, 1) 平面着色，
  // 位置 (x, y + s*0.15, z)、旋转 (i*0.3, ry, i*0.2)、缩放 (s*1.2, s*0.68, s)。
  const rockBatch = batches.get('island_rock');
  const dodeca = createDodecahedronGeometry(1.0, 1, { normals: 'flat' }).unwrap();
  const dPos = dodeca.attributes.position as Float32Array;
  const dNrm = dodeca.attributes.normal as Float32Array;
  const dUv = dodeca.attributes.uv as Float32Array;
  const dIdx = dodeca.indices as unknown as Uint16Array;
  plan.boulders.forEach((b, idx) => {
    const mat: Frame = { o: [0, 0, 0], m: eulerAxes(idx * 0.3, b.ry, idx * 0.2) };
    const sc: V3 = [b.s * 1.2, b.s * 0.68, b.s];
    const hpx = -b.x, hpy = b.y + b.s * 0.15, hpz = -b.z;
    for (let t = 0; t < dIdx.length; t += 3) {
      const base = rockBatch.vertices.length / 8;
      for (let k = 0; k < 3; k++) {
        const vi = dIdx[t + k]!;
        const lp: V3 = [dPos[vi * 3]! * sc[0], dPos[vi * 3 + 1]! * sc[1], dPos[vi * 3 + 2]! * sc[2]];
        const ln: V3 = [dNrm[vi * 3]!, dNrm[vi * 3 + 1]!, dNrm[vi * 3 + 2]!];
        const rp = mvec(mat, lp);
        const rn = normV(mvec(mat, ln));
        rockBatch.vertices.push(-(hpx + rp[0]), hpy + rp[1], -(hpz + rp[2]), -rn[0], rn[1], -rn[2], dUv[vi * 2] ?? 0, dUv[vi * 2 + 1] ?? 0);
      }
      rockBatch.indices.push(base, base + 1, base + 2);
    }
  });
}

// ════════════════════════════ 4) 鲜鱼回收店 (FISH BUYER) ════════════════════════════
/**
 * 1:1 移植 F:/download/fish_buyer_3d.html 的鲜鱼回收店：
 * - 5.6×4.6m 灰褐挂板木屋（B_Z0=-0.6，门廊进深 2.4m）+ 8.2×8.2m 木栈台（与码头地面齐平）；
 * - 陡坡铁皮屋顶、山墙、烟囱、檐沟落水管、屋面「FISH BUYER · 鲜鱼回收店」大招牌与双头灯；
 * - 结算服务窗、侧/后窗、后门、室外吊秤、黑板价目表、分拣台（冰+银鱼+水龙头+水槽）、
 *   白色冰柜、蓝色鱼箱、卸货区铭牌、门廊笼灯、雨水桶与水管、木箱、配电箱、冷柜外机与风扇、气瓶、柴垛；
 * - 室内隔墙、冷藏货架+鱼箱、收银柜台+账本+钱箱+圆凳。
 * 源码坐标正面朝 +Z；游戏世界 = [cx - x, groundY - DOCK_Y + y, cz - z]。
 * 源码中依附独立海面的 140m 水面 / 下层卸货台与台阶 / 水下木桩斜撑 / 护舷轮胎 / 停泊小艇不随店放到广场。
 */
export function appendFishBuyerShop(batches: Batches, b: Building): void {
  const e = makeEmitter(batches);
  const ext = b as Building & {
    body_size?: readonly [number, number];
    peak_height?: number;
    cabin_z_m?: number;
    porch_depth_m?: number;
    dock_width_m?: number;
    dock_depth_m?: number;
    dock_z_m?: number;
    dock_height_m?: number;
  };
  const [cx, cz] = b.center as [number, number];
  const groundY = cfg.plaza.height_m;
  const { trim, market } = cfg.harbor_finish;
  const B_W = ext.body_size?.[0] ?? 5.6;
  const B_D = ext.body_size?.[1] ?? 4.6;
  const B_Z0 = ext.cabin_z_m ?? -0.6;
  const B_FRONT = B_Z0 + B_D / 2;
  const B_BACK = B_Z0 - B_D / 2;
  const PORCH_D = ext.porch_depth_m ?? 2.4;
  const PORCH_EDGE = B_FRONT + PORCH_D;
  const WALL_H = b.height;
  const PEAK_H = ext.peak_height ?? 4.75;
  const DOCK_W = ext.dock_width_m ?? 8.2;
  const DOCK_D = ext.dock_depth_m ?? 8.2;
  const DOCK_Z = ext.dock_z_m ?? 0.5;
  const DOCK_Y = ext.dock_height_m ?? 1.2;
  const wt = 0.16;

  const BASE: Frame = { o: [-cx, groundY - DOCK_Y, -cz], m: [[1, 0, 0], [0, 1, 0], [0, 0, 1]] };
  const L = (parent: Frame, x: number, y: number, z: number, rx = 0, ry = 0, rz = 0): Frame =>
    childFrame(parent, F(x, y, z, rx, ry, rz));

  // 贴图盒体：BoxGeometry 面 UV × 源码 Textures.repeat
  const sidingBox = (w: number, h: number, d: number, x: number, y: number, z: number, fr: Frame = BASE, rx = 0, ry = 0, rz = 0) =>
    e.boxUV('fbb_siding', [w, h, d], [x, y, z], fr, rx, ry, rz, 2, 1);
  const dockBox = (w: number, h: number, d: number, x: number, y: number, z: number, fr: Frame = BASE, rx = 0, ry = 0, rz = 0) =>
    e.boxUV('fbb_dock', [w, h, d], [x, y, z], fr, rx, ry, rz, 3, 2);
  const tinBox = (w: number, h: number, d: number, x: number, y: number, z: number, fr: Frame = BASE, rx = 0, ry = 0, rz = 0) =>
    e.boxUV('fbb_tin', [w, h, d], [x, y, z], fr, rx, ry, rz, 2, 2);
  const box = (key: string, w: number, h: number, d: number, x: number, y: number, z: number, fr: Frame = BASE, rx = 0, ry = 0, rz = 0) =>
    e.box(key, [w, h, d], [x, y, z], fr, rx, ry, rz, 1);
  const labeledBox = (key: string, w: number, h: number, d: number, x: number, y: number, z: number) =>
    e.boxUV(key, [w, h, d], [x, y, z], BASE, 0, 0, 0, 1, 1);

  const addWindow = (w: number, h: number, x: number, y: number, z: number, rotY = 0) => {
    const FR = L(BASE, x, y, z, 0, rotY, 0);
    box('fbb_dark_timber', w, 0.07, 0.14, 0, h / 2, 0, FR);
    box('fbb_dark_timber', w, 0.08, 0.18, 0, -h / 2, 0.02, FR);
    box('fbb_dark_timber', 0.07, h, 0.14, -w / 2, 0, 0, FR);
    box('fbb_dark_timber', 0.07, h, 0.14, w / 2, 0, 0, FR);
    box('fbb_dark_timber', 0.035, h - 0.1, 0.08, 0, 0, 0, FR);
    box('fbb_dark_timber', w - 0.1, 0.035, 0.08, 0, 0, 0, FR);
    e.plane('fbb_glass', (w - 0.1) / 2, (h - 0.1) / 2, [0, 0, 0], FR);
  };

  const addCageLamp = (x: number, y: number, z: number) => {
    const FR = L(BASE, x, y, z);
    // ConeGeometry(0.15, 0.11, 12)：底半径 0.15 在 -y，尖在 +y
    e.cyl('fbb_dark_iron', [0, -0.055, 0], [0, 0.055, 0], 0.15, 0.001, FR, 12);
    // 灯泡 CylinderGeometry(0.055, 0.048, 0.14, 10) @ y=-0.09
    e.cyl('fbb_lamp_glow', [0, -0.16, 0], [0, -0.02, 0], 0.048, 0.055, FR, 10);
    // 铁丝笼（wireframe 6 边圆柱）→ 6 根细铁条 + 上下细环
    for (let i = 0; i < 6; i++) {
      const a = (i / 6) * Math.PI * 2;
      box('fbb_dark_iron', 0.012, 0.16, 0.012, Math.cos(a) * 0.065, -0.09, Math.sin(a) * 0.065, FR);
    }
    e.torus('fbb_dark_iron', 0.065, 0.008, [0, -0.02, 0], FR, Math.PI / 2, 0, 0, 0, Math.PI * 2, 12, 6);
    e.torus('fbb_dark_iron', 0.065, 0.008, [0, -0.16, 0], FR, Math.PI / 2, 0, 0, 0, Math.PI * 2, 12, 6);
  };

  const addSilverFish = (fr: Frame, x: number, y: number, z: number, rotY: number, sc: number) => {
    const FF = L(fr, x, y, z, 0, rotY, 0);
    // body SphereGeometry(0.06, 10, 8) scale(2.8, 0.72, 0.45)
    e.ell('fbb_silver_fish', [0.06 * 2.8 * sc, 0.06 * 0.72 * sc, 0.06 * 0.45 * sc], [0, 0, 0], FF, 10, 8);
    const eye = market.fishEye * sc;
    for (const side of [-1,1]) {
      e.ell('fbb_dark_iron', [eye, eye, eye], [sc * .12, eye, eye * 2 * side], FF, 6, 4);
    }
    // tail ConeGeometry(0.05, 0.1, 4) rx?: rotation.z = -PI/2, position.x = -0.18
    const TF = L(FF, -0.18 * sc, 0, 0, 0, 0, -Math.PI / 2);
    e.cyl('fbb_galv', [0, -0.05 * sc, 0], [0, 0.05 * sc, 0], 0.05 * sc, 0.001, TF, 4);
  };

  const addFishCrate = (fr: Frame, x: number, y: number, z: number, ry: number, withFish: boolean) => {
    const CF = L(fr, x, y, z, 0, ry, 0);
    const { crateWidth: w, crateHeight: h, crateDepth: d, iceRib: r, buttons } = market;
    box('fbb_blue_crate', w, h, d, 0, h / 2, 0, CF);
    for (const y of [r, h - r]) box('fbb_blue_crate', w+r, r, d+r, 0, y, 0, CF);
    for (const side of [-1,1]) {
      for (let j = 1; j < buttons; j++) {
        box('fbb_blue_crate', r, h-r, r, w * (j/buttons - .5), h/2, d/2 * side, CF);
      }
      box('fbb_dark_iron',r,w/12,d/2,w/2*side,h*2/3,0,CF);
    }
    if (!withFish) return;
    box('fbb_ice', 0.56, 0.06, 0.36, 0, 0.28, 0, CF);
    for (let i = 0; i < 3; i++) {
      addSilverFish(CF, (i - 1) * 0.14, 0.33, (i % 2 - 0.5) * 0.08, (i - 1) * 0.35, 0.85);
    }
  };

  // ════════════════ 木栈台（与广场地面齐平，替代源码独立海面底座） ════════════════
  // 用店内地板厚度的一半抬高栈台，避免栈台顶面与广场地面共面闪烁。
  const shopFloorThickness = 0.04;
  dockBox(DOCK_W, 0.16, DOCK_D, 0, DOCK_Y - 0.08 + shopFloorThickness / 2, DOCK_Z);
  box('fbb_dark_timber', 8.32, 0.22, 0.18, 0, DOCK_Y - 0.14, 4.62);
  box('fbb_dark_timber', 8.32, 0.22, 0.18, 0, DOCK_Y - 0.14, -3.62);
  // 前缘系缆桩 + 麻绳盘
  for (const bx of [-3.85, -1.3, 1.3, 3.85]) {
    e.cyl('fbb_dark_timber', [bx, DOCK_Y, 4.4], [bx, DOCK_Y + 0.58, 4.4], 0.14, 0.13, BASE, 12);
    for (let r = 0; r < 3; r++) {
      e.torus('fbb_rope', 0.145, 0.022, [bx, DOCK_Y + 0.16 + r * 0.05, 4.4], BASE, Math.PI / 2, 0, 0, 0, Math.PI * 2, 14, 6);
    }
  }

  // ════════════════ 建筑主体 ════════════════
  dockBox(B_W, shopFloorThickness, B_D, 0, DOCK_Y + shopFloorThickness, B_Z0);
  for (const [tx, tz] of [[-B_W / 2, B_BACK], [B_W / 2, B_BACK], [-B_W / 2, B_FRONT], [B_W / 2, B_FRONT]] as const) {
    box('fbb_dark_timber', 0.2, WALL_H, 0.2, tx, DOCK_Y + WALL_H / 2, tz);
  }
  // 前墙（右侧 +0.45..+2.05 为结算窗洞口）
  sidingBox(3.25, WALL_H, wt, -1.175, DOCK_Y + WALL_H / 2, B_FRONT);
  sidingBox(1.6, 1.05, wt, 1.25, DOCK_Y + 0.525, B_FRONT);
  sidingBox(1.6, 0.72, wt, 1.25, DOCK_Y + WALL_H - 0.36, B_FRONT);
  sidingBox(0.75, WALL_H, wt, 2.425, DOCK_Y + WALL_H / 2, B_FRONT);
  box('fbb_dark_timber', 1.72, 0.07, 0.38, 1.25, DOCK_Y + 1.06, B_FRONT + 0.08);
  box('fbb_dark_timber', 1.72, 0.07, 0.2, 1.25, DOCK_Y + 2.24, B_FRONT);
  // 左墙 + 窗
  sidingBox(wt, WALL_H, B_D, -B_W / 2, DOCK_Y + WALL_H / 2, B_Z0);
  addWindow(1.05, 1.08, -B_W / 2 - 0.02, DOCK_Y + 1.68, B_Z0 + 0.35, Math.PI / 2);
  // 右墙 + 窗 + 百叶窗板
  sidingBox(wt, WALL_H, B_D, B_W / 2, DOCK_Y + WALL_H / 2, B_Z0);
  addWindow(1.0, 1.0, B_W / 2 + 0.02, DOCK_Y + 1.65, B_Z0 + 0.85, Math.PI / 2);
  box('fbb_dark_timber', 0.1, 2.08, 0.94, B_W / 2 + 0.05, DOCK_Y + 1.04, B_Z0 - 0.95);
  sidingBox(0.12, 1.96, 0.82, B_W / 2 + 0.06, DOCK_Y + 1.04, B_Z0 - 0.95);
  // 后墙 + 后门
  sidingBox(B_W, WALL_H, wt, 0, DOCK_Y + WALL_H / 2, B_BACK);
  box('fbb_dark_timber', 1.02, 2.1, 0.1, -1.45, DOCK_Y + 1.05, B_BACK - 0.05);
  sidingBox(0.9, 1.98, 0.12, -1.45, DOCK_Y + 1.05, B_BACK - 0.06);

  // 陡坡山墙屋顶（前后山墙凸出 wt，与 ExtrudeGeometry 一致）
  const RISE = PEAK_H - WALL_H;
  const halfSpan = B_W / 2 + trim.overhang[1]!;
  const roofEnd = trim.roofEnd[1]!;
  finishShop(e, BASE, {
    width: B_W, depth: B_D, front: B_FRONT, porch: PORCH_D, floor: DOCK_Y,
    height: WALL_H, peak: PEAK_H, span: halfSpan, roofEnd,
  }, 'fish');
  const slopeLen = Math.hypot(halfSpan, RISE);
  const slopeAng = Math.atan2(RISE, halfSpan);
  const gxL = -B_W / 2 - 0.1, gxR = B_W / 2 + 0.1;
  const gyB = DOCK_Y + WALL_H, gyP = gyB + RISE;
  const addGablePrism = (z0: number, z1: number) => {
    const uv = 0.35;
    e.triF('fbb_siding', [gxL, gyB, z1], [gxR, gyB, z1], [0, gyP, z1], BASE, [[gxL * uv, gyB * uv], [gxR * uv, gyB * uv], [0, gyP * uv]]);
    e.triF('fbb_siding', [gxR, gyB, z0], [gxL, gyB, z0], [0, gyP, z0], BASE, [[gxR * uv, gyB * uv], [gxL * uv, gyB * uv], [0, gyP * uv]]);
    // 左右斜边侧面
    e.triF('fbb_siding', [gxL, gyB, z0], [gxL, gyB, z1], [0, gyP, z1], BASE, [[gxL * uv, z0 * uv], [gxL * uv, z1 * uv], [0, gyP * uv]]);
    e.triF('fbb_siding', [gxL, gyB, z0], [0, gyP, z1], [0, gyP, z0], BASE, [[gxL * uv, z0 * uv], [0, gyP * uv], [0, gyP * uv]]);
    e.triF('fbb_siding', [0, gyP, z0], [0, gyP, z1], [gxR, gyB, z1], BASE, [[0, gyP * uv], [0, gyP * uv], [gxR * uv, z1 * uv]]);
    e.triF('fbb_siding', [0, gyP, z0], [gxR, gyB, z1], [gxR, gyB, z0], BASE, [[0, gyP * uv], [gxR * uv, z1 * uv], [gxR * uv, z0 * uv]]);
  };
  addGablePrism(B_FRONT - wt / 2, B_FRONT + wt / 2);
  addGablePrism(B_BACK - wt / 2, B_BACK + wt / 2);

  // 后山墙通风窗 + 百叶
  box('fbb_dark_timber', 0.56, 0.52, 0.08, 0, DOCK_Y + WALL_H + 0.78, B_BACK - 0.1);
  for (let i = -2; i <= 2; i++) {
    sidingBox(0.44, 0.04, 0.09, 0, DOCK_Y + WALL_H + 0.78 + i * 0.085, B_BACK - 0.11);
  }
  // 双坡铁皮屋面 + 屋脊盖板
  tinBox(slopeLen, 0.08, B_D + 2 * roofEnd, -halfSpan / 2, DOCK_Y + WALL_H + RISE / 2 - 0.04, B_Z0, BASE, 0, 0, slopeAng);
  tinBox(slopeLen, 0.08, B_D + 2 * roofEnd, halfSpan / 2, DOCK_Y + WALL_H + RISE / 2 - 0.04, B_Z0, BASE, 0, 0, -slopeAng);
  box('fbb_galv', 0.22, 0.1, B_D + 0.84, 0, DOCK_Y + PEAK_H + 0.02, B_Z0);
  // 烟囱 + 帽 + 檐沟 + 落水管
  e.cyl('fbb_galv', [-1.55, DOCK_Y + 4.15 - 0.675, B_Z0 - 0.65], [-1.55, DOCK_Y + 4.15 + 0.675, B_Z0 - 0.65], 0.1, 0.1, BASE, 12);
  e.cyl('fbb_dark_iron', [-1.55, DOCK_Y + 4.9 - 0.06, B_Z0 - 0.65], [-1.55, DOCK_Y + 4.9 + 0.06, B_Z0 - 0.65], 0.2, 0.001, BASE, 12);
  box('fbb_galv', 0.1, 0.1, B_D + 0.72, -B_W / 2 - 0.45, DOCK_Y + WALL_H - 0.18, B_Z0);
  e.cyl('fbb_galv', [-B_W / 2 - 0.45, DOCK_Y + 1.8 - 1.1, B_Z0 + 0.95], [-B_W / 2 - 0.45, DOCK_Y + 1.8 + 1.1, B_Z0 + 0.95], 0.04, 0.04, BASE, 8);

  // 门廊立柱、横梁与斜铁皮雨棚
  for (const px of market.posts) {
    box('fbb_dark_timber', 0.14, market.postHeight, 0.14, px, DOCK_Y + market.postHeight / 2, PORCH_EDGE - market.postInset);
  }
  box('fbb_dark_timber', B_W + 0.3, 0.14, 0.16, 0, DOCK_Y + 2.38, PORCH_EDGE - 0.12);
  tinBox(B_W + market.width, trim.roofThickness, PORCH_D + market.roofDepth, 0, DOCK_Y + market.roofY,
    B_FRONT + PORCH_D / 2 + market.roofOffset, BASE, market.pitch, 0, 0);

  // ── 屋面大招牌：FISH BUYER · 鲜鱼回收店（3.20×0.80×0.12，立面朝前） ──
  const SG = L(BASE, 0, DOCK_Y + 3.06, PORCH_EDGE - 0.24);
  box('fbb_dark_timber', 3.20, 0.80, 0.12, 0, 0, 0, SG);
  e.plane('fbb_main_sign', 1.58, 0.38, [0, 0, 0.066], SG);
  box('fbb_dark_timber', 3.36, 0.08, 0.16, 0, 0.44, 0.01, SG);
  box('fbb_dark_timber', 3.36, 0.08, 0.16, 0, -0.44, 0.01, SG);
  box('fbb_dark_timber', 0.08, 0.80, 0.16, -1.64, 0, 0.01, SG);
  box('fbb_dark_timber', 0.08, 0.80, 0.16, 1.64, 0, 0.01, SG);
  for (const mx of [-1.15, 1.15]) {
    box('fbb_dark_iron', 0.08, 0.78, 0.08, mx, -0.34, -0.10, SG);
    box('fbb_dark_iron', 0.05, 0.05, 0.85, mx, 0.18, -0.46, SG);
  }
  for (const lx of [-0.85, 0.85]) {
    box('fbb_dark_iron', 0.03, 0.22, 0.03, lx, 0.56, -0.02, SG);
    box('fbb_dark_iron', 0.03, 0.03, 0.34, lx, 0.66, 0.14, SG);
    const HF = L(SG, lx, 0.60, 0.30, -0.35, 0, 0);
    e.cyl('fbb_dark_iron', [0, -0.05, 0], [0, 0.05, 0], 0.11, 0.001, HF, 10);
    e.ell('fbb_sign_bulb', [0.04, 0.04, 0.04], [lx, 0.55, 0.31], SG, 8, 6, 0, Math.PI);
  }

  // ════════════════ 室外道具（四个立面） ════════════════
  // 左前：吊秤、防水围裙、黑板价目表
  const SC = L(BASE, -2.35, DOCK_Y + 2.32, PORCH_EDGE - 0.32);
  e.cyl('fbb_dark_iron', [0, 0, 0], [0, -0.38, 0], 0.01, 0.01, SC, 6);
  e.cyl('fbb_dark_iron', [0, -0.52, -0.03], [0, -0.52, 0.03], 0.18, 0.18, SC, 18);
  e.discF('fbb_scale_face', 0.18, [0, -0.52, 0.031], SC, 24);
  e.cyl('fbb_steel', [0, -1.03, 0], [0, -0.97, 0], 0.18, 0.24, SC, 14);
  labeledBox('fbb_chalkboard', 1.35, 0.9, 0.04, -1.55, DOCK_Y + 1.82, B_FRONT + 0.1);
  for (const ax of [-0.62, -0.34]) box('fbb_rubber', 0.24, 0.74, 0.04, ax, DOCK_Y + 1.48, B_FRONT + 0.11);

  // 前中：不锈钢分拣台（冰、银鱼、水槽、水龙头）
  const ST = L(BASE, -1.35, DOCK_Y, B_FRONT + 0.72);
  box('fbb_steel', 1.65, 0.06, 0.78, 0, 0.88, 0, ST);
  for (const [lx, lz] of [[-0.76, -0.32], [0.76, -0.32], [-0.76, 0.32], [0.76, 0.32]] as const) {
    box('fbb_galv', 0.05, 0.88, 0.05, lx, 0.44, lz, ST);
  }
  box('fbb_dark_iron', 0.46, 0.14, 0.42, -0.5, 0.84, 0, ST);
  e.cyl('fbb_steel', [-0.5, 1.06 - 0.17, -0.26], [-0.5, 1.06 + 0.17, -0.26], 0.018, 0.016, ST, 8);
  box('fbb_ice', 0.82, 0.04, 0.48, 0.28, 0.93, 0.02, ST);
  for (let i = 0; i < 4; i++) {
    addSilverFish(ST, 0.04 + i * 0.16, 0.97, (i % 2 - 0.5) * 0.12, (i - 1.5) * 0.25, 0.95);
  }
  // 白色保温冰柜 + 双层鱼箱
  box('fbb_white_cooler', 1.12, 0.56, 0.62, 2.05, DOCK_Y + 0.28, B_FRONT + 0.62);
  box('fbb_white', 1.16, 0.07, 0.66, 2.05, DOCK_Y + 0.58, B_FRONT + 0.62);
  addFishCrate(BASE, 2.15, DOCK_Y, PORCH_EDGE - 0.45, 0, true);
  addFishCrate(BASE, 2.15, DOCK_Y + 0.3, PORCH_EDGE - 0.45, 0.08, true);
  // 卸货区铭牌 + 门廊笼灯
  labeledBox('fbb_unload_label', 0.96, 0.3, 0.04, 2.75, DOCK_Y + 1.9, PORCH_EDGE - 0.02);
  addCageLamp(1.25, DOCK_Y + 2.34, B_FRONT + 0.58);

  // 左侧：雨水桶、绿色水管、叠放木箱
  e.cyl('fbb_dark_timber', [-B_W / 2 - 0.45, DOCK_Y, B_Z0 + 0.95], [-B_W / 2 - 0.45, DOCK_Y + 0.84, B_Z0 + 0.95], 0.25, 0.28, BASE, 14);
  for (let i = 0; i < 3; i++) {
    e.torus('fbb_hose', 0.22 + i * 0.028, 0.02, [-B_W / 2 - 0.12, DOCK_Y + 0.88, B_Z0 - 0.25], BASE, 0, Math.PI / 2, 0, 0, Math.PI * 2, 18, 8);
  }
  sidingBox(0.58, 0.42, 0.68, -B_W / 2 - 0.42, DOCK_Y + 0.21, B_Z0 - 1.25);
  box('fbb_dark_timber', 0.48, 0.36, 0.54, -B_W / 2 - 0.42, DOCK_Y + 0.6, B_Z0 - 1.25);

  // 右侧：配电箱、线管、鱼箱
  box('fbb_galv', 0.14, 0.52, 0.38, B_W / 2 + 0.12, DOCK_Y + 1.68, B_Z0 - 0.12);
  e.cyl('fbb_galv', [B_W / 2 + 0.12, DOCK_Y + 0.72 - 0.7, B_Z0 - 0.12], [B_W / 2 + 0.12, DOCK_Y + 0.72 + 0.7, B_Z0 - 0.12], 0.018, 0.018, BASE, 8);
  addFishCrate(BASE, B_W / 2 + 0.48, DOCK_Y, B_Z0 + 0.82, 0, false);

  // 后侧：壁灯、冷柜外机（旋转风扇）、液化气瓶、柴垛
  addCageLamp(-1.45, DOCK_Y + 2.38, B_BACK - 0.22);
  const ACF = L(BASE, 0.55, DOCK_Y + 0.42, B_BACK - 0.34);
  box('fbb_ac_body', 0.96, 0.72, 0.42, 0, 0, 0, ACF);
  e.torus('fbb_dark_iron', 0.25, 0.025, [-0.14, 0, -0.22], ACF, 0, 0, 0, 0, Math.PI * 2, 18, 8);
  for (let bIdx = 0; bIdx < 4; bIdx++) {
    const BF = L(ACF, -0.14, 0, -0.21, 0, 0, (bIdx / 4) * Math.PI);
    box('fbb_dark_iron', 0.42, 0.07, 0.015, 0, 0, 0, BF);
  }
  e.cyl('fbb_lpg1', [1.42, DOCK_Y, B_BACK - 0.28], [1.42, DOCK_Y + 0.92, B_BACK - 0.28], 0.14, 0.14, BASE, 14);
  e.cyl('fbb_lpg2', [1.8, DOCK_Y, B_BACK - 0.28], [1.8, DOCK_Y + 0.92, B_BACK - 0.28], 0.14, 0.14, BASE, 14);
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 4 - r; c++) {
      const x = 2.12 + c * 0.14 + r * 0.07, y = DOCK_Y + 0.07 + r * 0.11;
      const LOGF = L(BASE, x, y, B_BACK - 0.3, Math.PI / 2, 0, 0);
      e.cyl('fbb_log', [0, -0.22, 0], [0, 0.22, 0], 0.065, 0.06, LOGF, 8);
    }
  }

  // ════════════════ 室内（冷藏间 + 收银间） ════════════════
  box('fbb_int_wall', 0.12, WALL_H - 0.1, 2.9, 0.2, DOCK_Y + (WALL_H - 0.1) / 2, B_Z0 - 0.8);
  for (const rx of [-2.3, -1.0]) {
    box('fbb_steel', 0.04, 1.9, 0.04, rx, DOCK_Y + 0.95, -1.9);
  }
  box('fbb_steel', 1.4, 0.03, 0.5, -1.65, DOCK_Y + 0.82, -1.9);
  addFishCrate(BASE, -1.95, DOCK_Y + 0.83, -1.9, 0, true);
  addFishCrate(BASE, -1.35, DOCK_Y + 0.83, -1.9, 0, true);
  box('fbb_dark_timber', 1.75, 0.92, 0.56, 1.25, DOCK_Y + 0.46, B_FRONT - 0.48);
  box('fbb_ledger', 0.32, 0.03, 0.24, 1.05, DOCK_Y + 0.94, B_FRONT - 0.48);
  box('fbb_dark_iron', 0.28, 0.16, 0.22, 1.65, DOCK_Y + 1.0, B_FRONT - 0.48);
  e.cyl('fbb_dark_timber', [1.25, DOCK_Y + 0.575, B_FRONT - 1.18], [1.25, DOCK_Y + 0.625, B_FRONT - 1.18], 0.18, 0.18, BASE, 14);
}

export function appendIslandHarbor(batches: Batches): void {
  appendTerrain(batches);
  appendHarborEngineering(batches);
  appendVegetation(batches);
}
