import { meshFromInterleaved } from '@forgeax/engine/geometry';
import type { MeshAsset } from '@forgeax/engine/types';
import { GameConfig } from '../shared/game-config.ts';

type V3 = readonly [number, number, number];

// ───────────────────────── 小向量工具 ─────────────────────────
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const mul = (a: V3, s: number): V3 => [a[0] * s, a[1] * s, a[2] * s];
const len = (a: V3): number => Math.hypot(a[0], a[1], a[2]);
const nrm = (a: V3): V3 => {
  const l = len(a) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};
const dot = (a: V3, b: V3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V3, b: V3): V3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];

// ───────────────────────── SDF 基元 ─────────────────────────
function sdSegment(p: V3, a: V3, b: V3, r: number): number {
  const pa = sub(p, a);
  const ba = sub(b, a);
  const h = Math.max(0, Math.min(1, dot(pa, ba) / Math.max(1e-9, dot(ba, ba))));
  const d: V3 = [pa[0] - ba[0] * h, pa[1] - ba[1] * h, pa[2] - ba[2] * h];
  return len(d) - r;
}

function sdRoundBox(p: V3, c: V3, half: V3, r: number): number {
  const q: V3 = [
    Math.abs(p[0] - c[0]) - half[0],
    Math.abs(p[1] - c[1]) - half[1],
    Math.abs(p[2] - c[2]) - half[2],
  ];
  const outside = Math.hypot(Math.max(q[0], 0), Math.max(q[1], 0), Math.max(q[2], 0));
  const inside = Math.min(Math.max(q[0], Math.max(q[1], q[2])), 0);
  return outside + inside - r;
}

/** 椭球（近似有界 SDF，用于肌肉隆起，靠 smin 融合足够）。 */
function sdEllipsoid(p: V3, c: V3, r: V3): number {
  const q: V3 = [(p[0] - c[0]) / r[0], (p[1] - c[1]) / r[1], (p[2] - c[2]) / r[2]];
  const k0 = len(q);
  const k1 = len([q[0] / r[0], q[1] / r[1], q[2] / r[2]]);
  return (k0 * (k0 - 1)) / Math.max(1e-9, k1);
}

/** 多项式平滑最小值：融合宽度 k，是「指蹼 / 掌肌 / 指节过渡」的来源。 */
function smin(a: number, b: number, k: number): number {
  const h = Math.max(0, Math.min(1, 0.5 + (0.5 * (b - a)) / k));
  return b + (a - b) * h - k * h * (1 - h);
}

// ───────────────────────── 手的姿势数据 ─────────────────────────
/** 指骨弧线：指根直立，越靠指尖弯向掌心越多（屈肌腱的真实行为）。 */
function fingerPath(base: V3, length: number, curl: number, spreadX: number, steps: number): V3[] {
  const pts: V3[] = [base];
  let p: V3 = base;
  let dir: V3 = nrm([spreadX, 1, 0]);
  const stepLen = length / steps;
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const bend = (curl * 1.35 * (0.25 + t * 0.85) / steps) * Math.PI * 0.55;
    const c = Math.cos(bend);
    const s = Math.sin(bend);
    dir = nrm([dir[0], dir[1] * c + dir[2] * s, -dir[1] * s + dir[2] * c]);
    p = [p[0] + dir[0] * stepLen, p[1] + dir[1] * stepLen, p[2] + dir[2] * stepLen];
    pts.push(p);
  }
  return pts;
}

/** 指节膨大：两个高斯隆起（近节 / 中节关节）。 */
const jointProfile = (r0: number, r1: number) => (t: number): number => {
  const base = r0 + (r1 - r0) * Math.pow(t, 0.85);
  const b1 = 0.05 * Math.exp(-(((t - 0.30) / 0.10) ** 2));
  const b2 = 0.04 * Math.exp(-(((t - 0.63) / 0.10) ** 2));
  return base * (1 + b1 + b2);
};

type Blob = { readonly c: V3; readonly r: number };

export type HandMeshOptions = {
  readonly mirror?: boolean;
  readonly curl?: number;
  readonly gripRod?: boolean;
  readonly gripCurl?: number;
};

// ───────────────────────── 手的 SDF ─────────────────────────
/**
 * 右手 SDF（局部空间：+Y 指尖方向，+Z 手背，+X 拇指侧）。
 * 左手直接镜像 x 采样（法线由梯度求出，绕向由统一校正处理）。
 */
export function buildHandSdf(options: HandMeshOptions) {
  const curl = options.curl ?? 0.34;
  const gripRod = options.gripRod === true;
  const mirror = options.mirror === true;
  // 握竿时整手卷成钳形：四指绕竿约 148°（指尖压到竿的远侧），与 fp-hands 的
  // GRIP_LOCAL（竿轴在掌心上方 31 mm）配套：指尖与软木握把表面相切。
  const gripCurl = options.gripCurl ?? (gripRod ? GameConfig.fishing.grip_curl_rad : curl);

  // 手指链（食指 → 小指）。curlMul：握竿时小指卷得比食指多——真手就是这样。
  // 指距 26 mm：真人四指中线间距，指间留出清晰缝隙（smin 融合带宽 3.2 mm 只补指蹼）。
  const fingerDefs = [
    { x: 0.039, baseY: 0.098, length: 0.074, r0: 0.0084, spread: 0.0026, curlMul: 0.96 },
    { x: 0.013, baseY: 0.098, length: 0.081, r0: 0.0088, spread: 0.0011, curlMul: 1.0 },
    { x: -0.013, baseY: 0.0948, length: 0.076, r0: 0.0082, spread: -0.0013, curlMul: 1.05 },
    { x: -0.039, baseY: 0.0916, length: 0.062, r0: 0.0073, spread: -0.0028, curlMul: 1.12 },
  ];
  const fingerPaths: V3[][] = fingerDefs.map((f) =>
    fingerPath([f.x * GameConfig.fishing.finger_spacing_scale, f.baseY, 0], f.length, gripCurl * f.curlMul, f.spread, 14),
  );
  const fingerRadii = fingerDefs.map((f) => jointProfile(f.r0, f.r0 * 0.62));

  // 拇指链：放松时前倾对掌约 55°；握竿时更贴掌心、从下方抱住竿身。
  const thumbBase: V3 = gripRod
    ? [0.0378, 0.034, -0.006]
    : [0.0378, 0.030, -0.002];
  const thumbPts: V3[] = [thumbBase];
  {
    let p: V3 = thumbBase;
    let dir: V3 = nrm(gripRod ? [0.82, 0.62, -0.35] : [0.55, 0.78, -0.3]);
    const steps = 14;
    const stepLen = (0.061 * (gripRod ? 0.92 : 1)) / steps;
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      // 放松态：对掌弯约 80°；握竿态：拇指沿竿伸直、只轻抬 27° 贴住握把下缘。
      const bendTotal = gripRod ? 0.38 : 0.42 + gripCurl * 0.55;
      const bend = (bendTotal * (0.3 + t * 0.7) / steps) * Math.PI * 0.6;
      const c = Math.cos(bend);
      const s = Math.sin(bend);
      dir = nrm([dir[0] * c - dir[1] * s, dir[0] * s + dir[1] * c, dir[2]]);
      p = [p[0] + dir[0] * stepLen, p[1] + dir[1] * stepLen, p[2] + dir[2] * stepLen];
      thumbPts.push(p);
    }
  }

  const anatomy=GameConfig.fishing.detail;
  if(gripRod){
    const controls=anatomy.thumbGripPoints;
    thumbPts.length=0;
    for(let i=0;i<=14;i++){
      const t=i/14,u=1-t;
      thumbPts.push([0,1,2].map(axis=>u*u*u*controls[0]![axis]!+3*u*u*t*controls[1]![axis]!+3*u*t*t*controls[2]![axis]!+t*t*t*controls[3]![axis]!) as unknown as V3);
    }
  }

  // 指节背侧隆起 + 指甲：沿每条链的关节点计算
  const knuckles: Blob[] = [];
  const nails: { c: V3; r: V3; axisY: V3 }[] = [];

  const dorsalOf = (pts: V3[], j: number): V3 => {
    const prev = pts[Math.max(0, j - 1)]!;
    const next = pts[Math.min(pts.length - 1, j + 1)]!;
    const tangent = nrm(sub(next, prev));
    // 卷曲绕 X 轴：手背方向 = X×切线
    return nrm([0, -tangent[2], tangent[1]]);
  };

  for (const [fi, pts] of fingerPaths.entries()) {
    const radii = fingerRadii[fi]!;
    // 屈指时指背绷紧：握竿态指节球大幅放平，放松态保持膨大轮廓。
    const knuckleScale = gripRod ? 0.72 : 1.1;
    for (const jt of [0.30, 0.63]) {
      const j = Math.round(jt * (pts.length - 1));
      const r = radii(jt);
      knuckles.push({ c: add(pts[j]!, mul(dorsalOf(pts, j), r * 0.28)), r: r * knuckleScale });
    }
    // 指甲：指尖 + 背向偏移，薄椭球
    const tip = pts[pts.length - 1]!;
    const prev = pts[pts.length - 2]!;
    const tangent = nrm(sub(tip, prev));
    const dorsal = nrm([0, -tangent[2], tangent[1]]);
    const tipR = radii(1) * 0.92;
    nails.push({
      c: add(add(tip, mul(tangent, -0.004)), mul(dorsal, tipR * 0.55)),
      r: [tipR * 0.58, tipR * 1.05, 0.0026],
      axisY: tangent,
    });
  }
  // 拇指指甲 + 拇指指节
  {
    const tip = thumbPts[thumbPts.length - 1]!;
    const prev = thumbPts[thumbPts.length - 2]!;
    const tangent = nrm(sub(tip, prev));
    const dorsal = nrm([0, -tangent[2], tangent[1]]);
    const tipR = 0.0128 * 0.62;
    nails.push({
      c: add(add(tip, mul(tangent, -0.004)), mul(dorsal, tipR * 0.55)),
      r: [tipR * 0.6, tipR * 1.0, 0.0026],
      axisY: tangent,
    });
  }

  /** 右手距离场。 */
  const sdfRight = (p: V3): number => {
    let d = 1e9;
    d = smin(d, sdEllipsoid(p, anatomy.forearmCenter as unknown as V3, anatomy.forearmRadius as unknown as V3), anatomy.forearmBlend);
    const palm=GameConfig.fishing.detail;
    d = smin(d, sdEllipsoid(p, palm.palmCenter as unknown as V3, palm.palmRadius as unknown as V3), palm.palmBlend);
    for(const volume of anatomy.handVolumes){
      d=smin(d,sdEllipsoid(p,volume.center as unknown as V3,volume.radius as unknown as V3),volume.blend);
    }
    for(const finger of fingerDefs){
      const x=finger.x*GameConfig.fishing.finger_spacing_scale;
      d=smin(d,sdSegment(p,[x*anatomy.tendonRootSpread,anatomy.tendonStartY,anatomy.tendonStartZ],[x,finger.baseY,anatomy.tendonEndZ],anatomy.tendonRadius),anatomy.tendonBlend);
    }
    for(const finger of fingerDefs){
      const center:V3=[finger.x*GameConfig.fishing.finger_spacing_scale,finger.baseY+anatomy.fingerRootOffsetY,0];
      d=smin(d,sdEllipsoid(p,center,anatomy.fingerRootRadius as unknown as V3),anatomy.fingerRootBlend);
    }
    // 四指：每节胶囊沿弧线，融合带宽 3.2 mm——只在指根补一点皮肤蹼，指缝保持清晰
    for (const [fi, pts] of fingerPaths.entries()) {
      const radii = fingerRadii[fi]!;
      for (let j = 0; j < pts.length - 1; j++) {
        const t = (j + 0.5) / (pts.length - 1);
        const blend=anatomy.fingerTipBlend+(anatomy.fingerBaseBlend-anatomy.fingerTipBlend)*(1-t)**2;
        d = smin(d, sdSegment(p, pts[j]!, pts[j + 1]!, radii(t)), blend);
      }
    }
    // 指节背侧隆起
    for (const k of knuckles) d = smin(d, sdEllipsoid(p, k.c, [k.r, k.r, k.r * 0.88]), 0.0038);
    // 拇指链
    for (let j = 0; j < thumbPts.length - 1; j++) {
      const t = (j + 0.5) / (thumbPts.length - 1);
      const r = jointProfile(0.0128, 0.0128 * 0.6)(t);
      const blend=anatomy.thumbTipBlend+(anatomy.thumbBaseBlend-anatomy.thumbTipBlend)*(1-t)**2;
      d = smin(d, sdSegment(p, thumbPts[j]!, thumbPts[j + 1]!, r), blend);
    }
    // 指甲：薄椭球，只轻微融进指尖
    for (const n of nails) {
      // 椭球轴：r=[横向, 沿指尖切向, 背向厚度]
      const local: V3 = sub(p, n.c);
      const side = nrm(cross(n.axisY, [0, -n.axisY[2], n.axisY[1]]));
      const q: V3 = [dot(local, side) / n.r[0], dot(local, n.axisY) / n.r[1], dot(local, nrm(cross(side, n.axisY))) / n.r[2]];
      const k0 = len(q);
      const k1 = len([q[0] / n.r[0], q[1] / n.r[1], q[2] / n.r[2]]);
      d = smin(d, (k0 * (k0 - 1)) / Math.max(1e-9, k1), 0.0022);
    }
    const creaseY=anatomy.palmCenter[1]!*anatomy.creasePosition;
    const crease=Math.exp(-(((p[1]-creaseY)/anatomy.creaseWidth)**2));
    const palmSide=Math.max(0,Math.min(1,-p[2]/anatomy.palmRadius[2]!));
    return d+anatomy.creaseDepth*crease*palmSide;
  };

  return (p: V3): number =>
    mirror ? sdfRight([-p[0], p[1], p[2]]) : sdfRight(p);
}

// ───────────────────────── Surface Nets 网格化 ─────────────────────────
const CORNERS: readonly (readonly [number, number, number])[] = [
  [0, 0, 0], [1, 0, 0], [0, 1, 0], [1, 1, 0],
  [0, 0, 1], [1, 0, 1], [0, 1, 1], [1, 1, 1],
];
const EDGES: readonly (readonly [number, number])[] = [
  [0, 1], [2, 3], [4, 5], [6, 7],
  [0, 2], [1, 3], [4, 6], [5, 7],
  [0, 4], [1, 5], [2, 6], [3, 7],
];

type SurfaceNetsResult = {
  positions: Float32Array;
  normals: Float32Array;
  uvs: Float32Array;
  indices: number[];
};

/**
 * Surface Nets（对偶等值面）：每个跨越等值面的体胞放一个顶点（取棱交点均值），
 * 每条跨越边连出四边形。顶点法线取 SDF 梯度——光滑、无缝。
 */
function surfaceNets(f: (p: V3) => number, min: V3, cell: number, nx: number, ny: number, nz: number): SurfaceNetsResult {
  const sample = (x: number, y: number, z: number): number =>
    f([min[0] + x * cell, min[1] + y * cell, min[2] + z * cell]);

  // 全体采样
  const S = new Float32Array(nx * ny * nz);
  for (let z = 0; z < nz; z++) {
    for (let y = 0; y < ny; y++) {
      const row = (z * ny + y) * nx;
      for (let x = 0; x < nx; x++) S[row + x] = sample(x, y, z);
    }
  }
  const at = (x: number, y: number, z: number): number => S[(z * ny + y) * nx + x]!;

  // 每个体胞一个顶点
  const vx = nx - 1, vy = ny - 1, vz = nz - 1;
  const vidx = new Int32Array(vx * vy * vz).fill(-1);
  const posList: number[] = [];
  const norList: number[] = [];
  const uvList: number[] = [];

  const eps = cell * 0.5;
  const gradient = (px: number, py: number, pz: number): V3 => {
    const gx = f([px + eps, py, pz]) - f([px - eps, py, pz]);
    const gy = f([px, py + eps, pz]) - f([px, py - eps, pz]);
    const gz = f([px, py, pz + eps]) - f([px, py, pz - eps]);
    return nrm([gx, gy, gz]);
  };

  const cornerVal = new Float64Array(8);
  for (let cz = 0; cz < vz; cz++) {
    for (let cy = 0; cy < vy; cy++) {
      for (let cx = 0; cx < vx; cx++) {
        let allIn = true;
        let allOut = true;
        for (let i = 0; i < 8; i++) {
          const c = CORNERS[i]!;
          const v = at(cx + c[0], cy + c[1], cz + c[2]);
          cornerVal[i] = v;
          if (v > 0) allIn = false;
          else allOut = false;
        }
        if (allIn || allOut) continue;
        // 棱交点均值 → 顶点
        let ax = 0, ay = 0, az = 0, count = 0;
        for (const [i0, i1] of EDGES) {
          const d0 = cornerVal[i0]!, d1 = cornerVal[i1]!;
          if (d0 > 0 === d1 > 0) continue;
          const t = d0 / (d0 - d1);
          const c0 = CORNERS[i0]!, c1 = CORNERS[i1]!;
          ax += c0[0] + (c1[0] - c0[0]) * t;
          ay += c0[1] + (c1[1] - c0[1]) * t;
          az += c0[2] + (c1[2] - c0[2]) * t;
          count++;
        }
        if (count === 0) continue;
        const px = min[0] + (cx + ax / count) * cell;
        const py = min[1] + (cy + ay / count) * cell;
        const pz = min[2] + (cz + az / count) * cell;
        vidx[(cz * vy + cy) * vx + cx] = posList.length / 3;
        posList.push(px, py, pz);
        const g = gradient(px, py, pz);
        norList.push(g[0], g[1], g[2]);
        // 皮肤噪声贴图的平铺 UV：沿肢体展开
        uvList.push(px * 6.0, py * 6.0);
      }
    }
  }

  // 每条跨越边 → 四边形
  const indices: number[] = [];
  const cellVertex = (cx: number, cy: number, cz: number): number => {
    if (cx < 0 || cy < 0 || cz < 0 || cx >= vx || cy >= vy || cz >= vz) return -1;
    return vidx[(cz * vy + cy) * vx + cx]!;
  };
  const quad = (a: number, b: number, c: number, d: number): void => {
    if (a < 0 || b < 0 || c < 0 || d < 0) return;
    indices.push(a, b, c, a, c, d);
  };
  for (let z = 1; z < nz - 1; z++) {
    for (let y = 1; y < ny - 1; y++) {
      for (let x = 0; x < nx - 1; x++) {
        if (at(x, y, z) > 0 === at(x + 1, y, z) > 0) continue;
        // x 向棱：4 个相邻体胞
        quad(
          cellVertex(x, y - 1, z - 1),
          cellVertex(x, y, z - 1),
          cellVertex(x, y, z),
          cellVertex(x, y - 1, z),
        );
      }
    }
  }
  for (let z = 1; z < nz - 1; z++) {
    for (let y = 0; y < ny - 1; y++) {
      for (let x = 1; x < nx - 1; x++) {
        if (at(x, y, z) > 0 === at(x, y + 1, z) > 0) continue;
        quad(
          cellVertex(x - 1, y, z - 1),
          cellVertex(x, y, z - 1),
          cellVertex(x, y, z),
          cellVertex(x - 1, y, z),
        );
      }
    }
  }
  for (let z = 0; z < nz - 1; z++) {
    for (let y = 1; y < ny - 1; y++) {
      for (let x = 1; x < nx - 1; x++) {
        if (at(x, y, z) > 0 === at(x, y, z + 1) > 0) continue;
        quad(
          cellVertex(x - 1, y - 1, z),
          cellVertex(x, y - 1, z),
          cellVertex(x, y, z),
          cellVertex(x - 1, y, z),
        );
      }
    }
  }

  return {
    positions: new Float32Array(posList),
    normals: new Float32Array(norList),
    uvs: new Float32Array(uvList),
    indices,
  };
}

// ───────────────────────── 生成入口 ─────────────────────────
/**
 * 程序化第一人称手臂网格（策划 §18「程序化资产」）。
 *
 * 与放样管子不同，这版用 SDF 场 + Surface Nets 网格化：
 * - 平滑最小值融合自动生成**指蹼**（手指根部的皮肤连接）
 * - 拇指球肌 / 小指球肌 / 掌骨背侧脊让掌形有解剖结构
 * - 指节背侧隆起 + 指甲薄椭球融进指尖
 * - 法线取 SDF 梯度：全网格光滑无拼缝
 *
 * 手局部空间：+Y 指尖，+Z 手背，+X 拇指侧，前臂向 -Y 延伸 26 cm。
 */
export function buildArmMesh(options: HandMeshOptions = {}): MeshAsset {
  const sdf = buildHandSdf(options);
  const f = (p: V3) => sdf(p);
  const cell = GameConfig.fishing.hand_cell_m;
  const bounds=GameConfig.fishing.detail;
  const min: V3 = [bounds.handMin[0]!, bounds.handMin[1]!, bounds.handMin[2]!];
  const nx = Math.ceil((bounds.handMax[0]!-min[0]) / cell);
  const ny = Math.ceil((bounds.handMax[1]!-min[1]) / cell);
  const nz = Math.ceil((bounds.handMax[2]!-min[2]) / cell);
  const net = surfaceNets(f, min, cell, nx, ny, nz);

  const count = net.positions.length / 3;
  // 逐三角形校正绕向：面法线与顶点法线同向。
  const fixed = net.indices.slice();
  for (let t = 0; t < fixed.length; t += 3) {
    const a = fixed[t]!, b = fixed[t + 1]!, c = fixed[t + 2]!;
    const p0: V3 = [net.positions[a * 3]!, net.positions[a * 3 + 1]!, net.positions[a * 3 + 2]!];
    const p1: V3 = [net.positions[b * 3]!, net.positions[b * 3 + 1]!, net.positions[b * 3 + 2]!];
    const p2: V3 = [net.positions[c * 3]!, net.positions[c * 3 + 1]!, net.positions[c * 3 + 2]!];
    const face = cross(sub(p1, p0), sub(p2, p0));
    const nv: V3 = [
      net.normals[a * 3]! + net.normals[b * 3]! + net.normals[c * 3]!,
      net.normals[a * 3 + 1]! + net.normals[b * 3 + 1]! + net.normals[c * 3 + 1]!,
      net.normals[a * 3 + 2]! + net.normals[b * 3 + 2]! + net.normals[c * 3 + 2]!,
    ];
    if (dot(face, nv) < 0) {
      fixed[t + 1] = c;
      fixed[t + 2] = b;
    }
  }

  const interleaved = new Float32Array(count * 8);
  for (let i = 0; i < count; i++) {
    interleaved[i * 8] = net.positions[i * 3]!;
    interleaved[i * 8 + 1] = net.positions[i * 3 + 1]!;
    interleaved[i * 8 + 2] = net.positions[i * 3 + 2]!;
    interleaved[i * 8 + 3] = net.normals[i * 3]!;
    interleaved[i * 8 + 4] = net.normals[i * 3 + 1]!;
    interleaved[i * 8 + 5] = net.normals[i * 3 + 2]!;
    interleaved[i * 8 + 6] = net.uvs[i * 2]!;
    interleaved[i * 8 + 7] = net.uvs[i * 2 + 1]!;
  }
  const indices = count > 65535 ? new Uint32Array(fixed) : new Uint16Array(fixed);
  return meshFromInterleaved(interleaved, indices).unwrap();
}
