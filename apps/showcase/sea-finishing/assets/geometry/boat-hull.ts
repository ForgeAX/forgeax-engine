import { meshFromInterleaved } from '@forgeax/engine/geometry';
import type { MeshAsset } from '@forgeax/engine/types';
import { addMarineRadio, addHullStripes, addLifeRing, addInstruments, dressMotor, dressBench } from './boat-fittings.ts';
import { GameConfig, HarborReference } from '../shared/game-config.ts';

/**
 * 程序化海钓中控艇（Center Console Offshore Fishing Boat）网格生成器。
 *
 * 局部坐标系约定：
 * - `+Z` 船艏（前），`-Z` 船尾（后）
 * - `+Y` 向上，龙骨最低点 `y = 0`
 * - `+X` 右舷，`-X` 左舷
 * - 基准船长 6.0 m、舷宽 2.16 m、船艏舷缘高 1.04 m（场景中按配表 `scale` 缩放至 ~7.8 m）
 *
 * 关键防进水结构：
 * - 船底龙骨 `y = 0`（场景吃水 `draft_m = 0.34` 时世界 `y = -0.34 m`）
 * - 自排水主舱甲板 `FLOOR_Y_M = 0.46 m`（乘 1.3 后世界 `y = +0.258 m`），
 *   配合高前抛投平台（`y = 0.72 m`）与封闭艉部发动机井（`y = 0.58 m`），
 *   静止时甲板高于设计水线。船壳阻挡直接穿透的海面，越浪与甲板排水由独立的进水模型处理。
 */

const finish = HarborReference.boat_finish;
const LENGTH_M = 6.0;
const HALF_BEAM_M = 1.08;
const GUNWALE_WIDTH_M = 0.125;
/** 自排水主舱甲板高度（高于静止设计水线）。 */
const FLOOR_Y_M = 0.46;
/** 静止设计水线参考高度（对应 scale=1.3、draft_m=0.34）。 */
const WATERLINE_Y_M = 0.262;
/** 船艏前抛投甲板高度。 */
const BOW_DECK_Y_M = 0.72;
/** 船尾挂机槽（splashwell）底高度。 */
const SPLASHWELL_Y_M = 0.58;
/** 船尾左右活饵舱高度。 */
const STERN_BOX_Y_M = 0.74;
/** 纵向前抛投平台起止位置。 */
const BOW_DECK_Z0 = 1.18;
/** 纵向艉部箱体前壁位置。 */
const STERN_BOX_Z1 = -2.28;

export const BOAT_COCKPIT = {
  zMin: STERN_BOX_Z1 + 0.06,
  zMax: BOW_DECK_Z0 - 0.05,
  floorYM: FLOOR_Y_M + 0.008,
} as const;

type Key = readonly [number, number];
type Vec3 = readonly [number, number, number];

const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const scale3 = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const len3 = (a: Vec3): number => Math.hypot(a[0], a[1], a[2]);
const nrm = (a: Vec3): Vec3 => {
  const l = len3(a) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};
const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));

/** 单调保形分段三次 Hermite 插值（平滑无超调，让船体曲线顺滑自然）。 */
function smoothPiecewise(keys: readonly Key[], t: number): number {
  const n = keys.length;
  if (t <= keys[0]![0]) return keys[0]![1];
  if (t >= keys[n - 1]![0]) return keys[n - 1]![1];
  let i = 0;
  while (i < n - 2 && t > keys[i + 1]![0]) i++;
  const [x0, y0] = keys[i]!;
  const [x1, y1] = keys[i + 1]!;
  const h = x1 - x0;
  if (h <= 1e-8) return y0;

  const slope = (idx: number): number => {
    const [xa, ya] = keys[idx]!;
    const [xb, yb] = keys[idx + 1]!;
    return (yb - ya) / Math.max(1e-8, xb - xa);
  };
  const tangent = (idx: number): number => {
    if (idx === 0) return slope(0);
    if (idx === n - 1) return slope(n - 2);
    const m0 = slope(idx - 1);
    const m1 = slope(idx);
    if (m0 * m1 <= 0) return 0;
    return (2 * m0 * m1) / (m0 + m1);
  };

  const m0 = tangent(i);
  const m1 = tangent(i + 1);
  const s = (t - x0) / h;
  const s2 = s * s;
  const s3 = s2 * s;
  return (
    (2 * s3 - 3 * s2 + 1) * y0 +
    (s3 - 2 * s2 + s) * h * m0 +
    (-2 * s3 + 3 * s2) * y1 +
    (s3 - s2) * h * m1
  );
}

/** 舷缘半宽（m）：中后段宽大稳重，船艏修长收尖。 */
const BEAM_KEYS: readonly Key[] = [
  [0.0, 0.99],
  [0.18, 1.06],
  [0.38, 1.08],
  [0.58, 1.03],
  [0.74, 0.86],
  [0.86, 0.58],
  [0.94, 0.29],
  [0.985, 0.09],
  [1.0, 0.02],
];

/** 舭部硬折角半宽（m）：明显窄于舷缘以形成外飘船艏（Bow Flare）。 */
const CHINE_W_KEYS: readonly Key[] = [
  [0.0, 0.86],
  [0.2, 0.92],
  [0.42, 0.91],
  [0.62, 0.79],
  [0.78, 0.56],
  [0.9, 0.27],
  [0.965, 0.095],
  [1.0, 0.014],
];

/** 舭部折角高度（m）：中后段贴近水线，船艏优美上扬。 */
const CHINE_Y_KEYS: readonly Key[] = [
  [0.0, 0.23],
  [0.3, 0.21],
  [0.58, 0.24],
  [0.78, 0.34],
  [0.92, 0.49],
  [1.0, 0.64],
];

/** 龙骨线高度（m）：深 V 船底 + 前倾破浪弧形首柱（Raked Stem）。 */
const KEEL_Y_KEYS: readonly Key[] = [
  [0.0, 0.03],
  [0.28, 0.0],
  [0.58, 0.02],
  [0.76, 0.09],
  [0.88, 0.24],
  [0.955, 0.44],
  [1.0, 0.64],
];

/** 舷缘高度（m）：经典 S 形舷弧（Sheer Sweep），船艏昂扬。 */
const SHEER_Y_KEYS: readonly Key[] = [
  [0.0, 0.86],
  [0.26, 0.87],
  [0.52, 0.91],
  [0.76, 0.98],
  [0.92, 1.04],
  [1.0, 1.06],
];

const zFromT = (t: number): number => -LENGTH_M / 2 + LENGTH_M * t;
const tFromZ = (z: number): number => clamp((z + LENGTH_M / 2) / LENGTH_M, 0, 1);

function hullParams(t: number) {
  const z = zFromT(t);
  const beam = smoothPiecewise(BEAM_KEYS, t);
  const chineW = Math.min(smoothPiecewise(CHINE_W_KEYS, t), beam - 0.005);
  const keelY = smoothPiecewise(KEEL_Y_KEYS, t);
  const chineY = Math.max(keelY + 0.004, smoothPiecewise(CHINE_Y_KEYS, t));
  const sheerY = Math.max(chineY + 0.05, smoothPiecewise(SHEER_Y_KEYS, t));
  // 舷缘宽度在极尖船艏自然收敛，避免左右内壁交叉。
  const gunwaleW = Math.min(GUNWALE_WIDTH_M, Math.max(0.012, beam * 0.55));
  const innerW = Math.max(0.008, beam - gunwaleW);
  return { t, z, beam, chineW, keelY, chineY, sheerY, gunwaleW, innerW };
}

/**
 * 计算外船壳截面上高度 y 处的半宽 x(t, y)（覆盖从龙骨到舷缘的完整连续曲面）。
 */
export function hullOuterHalfWidthAt(z: number, y: number): number {
  return outerXAtY(tFromZ(z), y);
}

export function boatGunwaleAt(z: number) {
  const p = hullParams(tFromZ(z));
  return { halfWidth: p.beam, heightY: p.sheerY };
}

export function cockpitHalfWidthAt(z: number): number {
  const t = tFromZ(z), p = hullParams(t);
  return Math.max(0.006, Math.min(p.innerW - 0.03, outerXAtY(t, FLOOR_Y_M) - 0.035));
}

function outerXAtY(t: number, y: number): number {
  const p = hullParams(t);
  if (y <= p.keelY) return 0;
  if (y <= p.chineY) {
    const u = (y - p.keelY) / Math.max(1e-5, p.chineY - p.keelY);
    // 深 V 船底带微微凹弧（concave deadrise）+ 中部抑浪折棱感
    const strakeBump = Math.sin(u * Math.PI) * 0.014 * (1 - t * 0.65);
    return p.chineW * Math.pow(u, 0.95) + strakeBump;
  }
  const u = clamp((y - p.chineY) / Math.max(1e-5, p.sheerY - p.chineY), 0, 1);
  // 船艏外飘饱满弧度（Bow Flare）
  const flare = Math.sin(u * Math.PI) * (0.022 + 0.036 * Math.pow(t, 1.4));
  return lerp(p.chineW, p.beam, Math.pow(u, 0.86)) + flare;
}

/** 船体纵向采样点（船艏加密，使弧线顺滑圆润）。 */
function stationTs(count = 40): number[] {
  const ts: number[] = [];
  for (let i = 0; i < count; i++) {
    const u = i / (count - 1);
    // 略微向船艏偏移加密
    const t = 1 - Math.pow(1 - u, 1.18);
    ts.push(i === 0 ? 0 : i === count - 1 ? 1 : t);
  }
  return ts;
}

/** 防污底漆上沿（贴近水线且船艏微扬）。 */
const bottomPaintTopY = (t: number): number => 0.275 + 0.042 * Math.pow(t, 2.3);
/** 白色水线装饰细条（Boot Stripe）上沿。 */
const bootStripeTopY = (t: number): number => bottomPaintTopY(t) + 0.032;
/** 海军蓝舷侧上沿（距舷缘下方留出 5.5cm 亮白胶衣收边）。 */
const navyTopY = (t: number): number => hullParams(t).sheerY - 0.055;

/**
 * 高质量程序化网格收集器：
 * - 同一光滑曲面内部支持平滑法线；
 * - 不同面组独立顶点，保留锐利折角；
 * - 所有三角形自动按期望法线校验绕向，保证 0 反面与单位法线。
 */
export class BoatBatch {
  private positions: number[] = [];
  private normals: number[] = [];
  private uvs: number[] = [];
  private indices: number[] = [];

  get triCount(): number {
    return this.indices.length / 3;
  }

  private pushVert(p: Vec3, n: Vec3, u: number, v: number): number {
    this.positions.push(p[0], p[1], p[2]);
    this.normals.push(n[0], n[1], n[2]);
    this.uvs.push(u, v);
    return this.positions.length / 3 - 1;
  }

  /** 添加硬边平面三角形（独立法线）。 */
  flatTri(a: Vec3, b: Vec3, c: Vec3, wantNormal?: Vec3, uvScale = 1): void {
    let f = cross(sub(b, a), sub(c, a));
    const area2 = len3(f);
    if (area2 < 1e-8) return;
    let pa = a;
    let pb = b;
    let pc = c;
    if (wantNormal && dot(f, wantNormal) < 0) {
      pb = c;
      pc = b;
      f = scale3(f, -1);
    }
    const n = nrm(f);
    const axis =
      Math.abs(n[1]) >= Math.max(Math.abs(n[0]), Math.abs(n[2]))
        ? 1
        : Math.abs(n[0]) > Math.abs(n[2])
          ? 0
          : 2;
    const uvOf = (p: Vec3): [number, number] =>
      axis === 1 ? [p[0] * uvScale, p[2] * uvScale] : axis === 0 ? [p[2] * uvScale, p[1] * uvScale] : [p[0] * uvScale, p[1] * uvScale];
    const [ua, va] = uvOf(pa);
    const [ub, vb] = uvOf(pb);
    const [uc, vc] = uvOf(pc);
    const ia = this.pushVert(pa, n, ua, va);
    const ib = this.pushVert(pb, n, ub, vb);
    const ic = this.pushVert(pc, n, uc, vc);
    this.indices.push(ia, ib, ic);
  }

  /** 添加硬边四边形（自动拆两三角形并校验法线方向）。 */
  flatQuad(a: Vec3, b: Vec3, c: Vec3, d: Vec3, wantNormal?: Vec3, uvScale = 1): void {
    this.flatTri(a, b, c, wantNormal, uvScale);
    this.flatTri(a, c, d, wantNormal, uvScale);
  }

  /**
   * 光滑网格带（grid[row][col]），只在当前面组内累计平滑法线，
   * 不会污染相邻面组，从而做到「曲面丝滑、折角锋利」。
   */
  smoothGrid(
    grid: readonly (readonly Vec3[])[],
    wantNormal: (row: number, col: number, centroid: Vec3) => Vec3,
    uvFn?: (row: number, col: number, p: Vec3) => [number, number],
  ): void {
    const rows = grid.length;
    if (rows < 2) return;
    const cols = grid[0]!.length;
    if (cols < 2) return;

    const base = this.positions.length / 3;
    const accN = new Float32Array(rows * cols * 3);
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const p = grid[r]![c]!;
        const [u, v] = uvFn ? uvFn(r, c, p) : [c / (cols - 1), r / (rows - 1)];
        this.pushVert(p, [0, 0, 0], u, v);
      }
    }

    const addSmoothTri = (i0: number, i1: number, i2: number, r: number, c: number) => {
      const p0: Vec3 = [this.positions[i0 * 3]!, this.positions[i0 * 3 + 1]!, this.positions[i0 * 3 + 2]!];
      const p1: Vec3 = [this.positions[i1 * 3]!, this.positions[i1 * 3 + 1]!, this.positions[i1 * 3 + 2]!];
      const p2: Vec3 = [this.positions[i2 * 3]!, this.positions[i2 * 3 + 1]!, this.positions[i2 * 3 + 2]!];
      let f = cross(sub(p1, p0), sub(p2, p0));
      if (len3(f) < 1e-9) return;
      const centroid: Vec3 = [(p0[0] + p1[0] + p2[0]) / 3, (p0[1] + p1[1] + p2[1]) / 3, (p0[2] + p1[2] + p2[2]) / 3];
      const want = wantNormal(r, c, centroid);
      let a = i0;
      let b = i1;
      let cc = i2;
      if (dot(f, want) < 0) {
        b = i2;
        cc = i1;
        f = scale3(f, -1);
      }
      this.indices.push(a, b, cc);
      for (const idx of [a, b, cc]) {
        const local = idx - base;
        accN[local * 3] = accN[local * 3]! + f[0];
        accN[local * 3 + 1] = accN[local * 3 + 1]! + f[1];
        accN[local * 3 + 2] = accN[local * 3 + 2]! + f[2];
      }
    };

    for (let r = 0; r < rows - 1; r++) {
      for (let c = 0; c < cols - 1; c++) {
        const a = base + r * cols + c;
        const b = a + 1;
        const d = a + cols;
        const e = d + 1;
        addSmoothTri(a, b, e, r, c);
        addSmoothTri(a, e, d, r, c);
      }
    }

    for (let k = 0; k < rows * cols; k++) {
      const nx = accN[k * 3]!;
      const ny = accN[k * 3 + 1]!;
      const nz = accN[k * 3 + 2]!;
      const l = Math.hypot(nx, ny, nz);
      const gi = base + k;
      if (l > 1e-8) {
        this.normals[gi * 3] = nx / l;
        this.normals[gi * 3 + 1] = ny / l;
        this.normals[gi * 3 + 2] = nz / l;
      } else {
        const r = Math.floor(k / cols);
        const c = k % cols;
        const fallback = nrm(wantNormal(r, c, grid[r]![c]!));
        this.normals[gi * 3] = fallback[0];
        this.normals[gi * 3 + 1] = fallback[1];
        this.normals[gi * 3 + 2] = fallback[2];
      }
    }
  }

  /** 带偏航/俯仰的硬边长方体。 */
  box(center: Vec3, size: Vec3, pitchRad = 0, yawRad = 0, uvScale = 1): void {
    const cp = Math.cos(pitchRad);
    const sp = Math.sin(pitchRad);
    const cy = Math.cos(yawRad);
    const sy = Math.sin(yawRad);
    const pt = (lx: number, ly: number, lz: number): Vec3 => {
      const x0 = lx * size[0];
      const y0 = ly * size[1];
      const z0 = lz * size[2];
      // 先绕 X 俯仰，再绕 Y 偏航
      const y1 = y0 * cp - z0 * sp;
      const z1 = y0 * sp + z0 * cp;
      const x2 = x0 * cy + z1 * sy;
      const z2 = -x0 * sy + z1 * cy;
      return [center[0] + x2, center[1] + y1, center[2] + z2];
    };
    const dir = (lx: number, ly: number, lz: number): Vec3 => {
      const y1 = ly * cp - lz * sp;
      const z1 = ly * sp + lz * cp;
      return [lx * cy + z1 * sy, y1, -lx * sy + z1 * cy];
    };
    const p000 = pt(-0.5, -0.5, -0.5);
    const p100 = pt(0.5, -0.5, -0.5);
    const p101 = pt(0.5, -0.5, 0.5);
    const p001 = pt(-0.5, -0.5, 0.5);
    const p010 = pt(-0.5, 0.5, -0.5);
    const p110 = pt(0.5, 0.5, -0.5);
    const p111 = pt(0.5, 0.5, 0.5);
    const p011 = pt(-0.5, 0.5, 0.5);

    this.flatQuad(p010, p011, p111, p110, dir(0, 1, 0), uvScale); // 顶
    this.flatQuad(p000, p100, p101, p001, dir(0, -1, 0), uvScale); // 底
    this.flatQuad(p001, p101, p111, p011, dir(0, 0, 1), uvScale); // 前
    this.flatQuad(p100, p000, p010, p110, dir(0, 0, -1), uvScale); // 后
    this.flatQuad(p101, p100, p110, p111, dir(1, 0, 0), uvScale); // 右
    this.flatQuad(p000, p001, p011, p010, dir(-1, 0, 0), uvScale); // 左
  }

  /** 两点间圆管（含两端封盖，适合栏杆/支架/T-Top 管架/竿身）。 */
  tube(a: Vec3, b: Vec3, r0: number, r1 = r0, sides = 12, capStart = true, capEnd = true): void {
    const axis = sub(b, a);
    const L = len3(axis);
    if (L < 1e-6) return;
    const d = scale3(axis, 1 / L);
    const ref: Vec3 = Math.abs(d[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
    const u = nrm(cross(d, ref));
    const v = cross(d, u);

    const ring0: Vec3[] = [];
    const ring1: Vec3[] = [];
    for (let i = 0; i <= sides; i++) {
      const ang = (i / sides) * Math.PI * 2;
      const ca = Math.cos(ang);
      const sa = Math.sin(ang);
      const rad = add(scale3(u, ca), scale3(v, sa));
      ring0.push(add(a, scale3(rad, r0)));
      ring1.push(add(b, scale3(rad, r1)));
    }
    this.smoothGrid([ring0, ring1], (_r, _c, centroid) => {
      const t = clamp(dot(sub(centroid, a), d) / L, 0, 1);
      const onAxis = add(a, scale3(d, t * L));
      return sub(centroid, onAxis);
    });

    if (capStart) {
      const negD = scale3(d, -1);
      for (let i = 0; i < sides; i++) {
        this.flatTri(a, ring0[i + 1]!, ring0[i]!, negD);
      }
    }
    if (capEnd) {
      for (let i = 0; i < sides; i++) {
        this.flatTri(b, ring1[i]!, ring1[i + 1]!, d);
      }
    }
  }

  /** 沿任意 3D 折线放样圆管（适合弯曲船艏栏杆、橡胶护舷条、弯管 T-Top）。 */
  tubePath(points: readonly Vec3[], radius: number | ((idx: number) => number), sides = 10, closed = false): void {
    const n = points.length;
    if (n < 2) return;
    const rings: Vec3[][] = [];
    let prevU: Vec3 | null = null;

    for (let i = 0; i < n; i++) {
      const p = points[i]!;
      const pPrev = points[i === 0 ? (closed ? n - 2 : 0) : i - 1]!;
      const pNext = points[i === n - 1 ? (closed ? 1 : n - 1) : i + 1]!;
      const tangent = nrm(sub(pNext, pPrev));
      let u: Vec3;
      if (prevU) {
        const proj = sub(prevU, scale3(tangent, dot(prevU, tangent)));
        u = len3(proj) > 1e-4 ? nrm(proj) : nrm(cross(tangent, Math.abs(tangent[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0]));
      } else {
        u = nrm(cross(tangent, Math.abs(tangent[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0]));
      }
      prevU = u;
      const v = cross(tangent, u);
      const r = typeof radius === 'function' ? radius(i) : radius;
      const ring: Vec3[] = [];
      for (let s = 0; s <= sides; s++) {
        const ang = (s / sides) * Math.PI * 2;
        const rad = add(scale3(u, Math.cos(ang)), scale3(v, Math.sin(ang)));
        ring.push(add(p, scale3(rad, r)));
      }
      rings.push(ring);
    }

    this.smoothGrid(rings, (row, _col, centroid) => {
      const cA = points[row]!;
      const cB = points[Math.min(n - 1, row + 1)]!;
      const mid: Vec3 = [(cA[0] + cB[0]) / 2, (cA[1] + cB[1]) / 2, (cA[2] + cB[2]) / 2];
      return sub(centroid, mid);
    });

    if (!closed) {
      const d0 = nrm(sub(points[0]!, points[1]!));
      const d1 = nrm(sub(points[n - 1]!, points[n - 2]!));
      for (let s = 0; s < sides; s++) {
        this.flatTri(points[0]!, rings[0]![s + 1]!, rings[0]![s]!, d0);
        this.flatTri(points[n - 1]!, rings[n - 1]![s]!, rings[n - 1]![s + 1]!, d1);
      }
    }
  }

  /** 椭球（雷达圆罩、充气护舷封头、指南针球罩等）。 */
  ellipsoid(center: Vec3, radius: Vec3, segs = 18, rings = 12): void {
    const grid: Vec3[][] = [];
    for (let j = 0; j <= rings; j++) {
      const theta = (j / rings) * Math.PI;
      const st = Math.sin(theta);
      const ct = Math.cos(theta);
      const row: Vec3[] = [];
      for (let i = 0; i <= segs; i++) {
        const phi = (i / segs) * Math.PI * 2;
        row.push([
          center[0] + st * Math.cos(phi) * radius[0],
          center[1] + ct * radius[1],
          center[2] + st * Math.sin(phi) * radius[2],
        ]);
      }
      grid.push(row);
    }
    this.smoothGrid(grid, (_r, _c, centroid) => sub(centroid, center));
  }

  /** 圆角软包垫（厚实圆角盒，适合游艇坐垫与靠背）。 */
  roundedPad(center: Vec3, size: Vec3, bevel = 0.028, pitchRad = 0): void {
    const [w, h, d] = size;
    const bx = Math.min(bevel, w * 0.25);
    const by = Math.min(bevel, h * 0.35);
    const bz = Math.min(bevel, d * 0.25);
    const cp = Math.cos(pitchRad);
    const sp = Math.sin(pitchRad);
    const xform = (lx: number, ly: number, lz: number): Vec3 => [
      center[0] + lx,
      center[1] + ly * cp - lz * sp,
      center[2] + ly * sp + lz * cp,
    ];
    // 用 5 层平滑放样出圆角软包轮廓
    const layers: [number, number][] = [
      [-h / 2, 0.86],
      [-h / 2 + by, 1.0],
      [h / 2 - by, 1.0],
      [h / 2, 0.88],
    ];
    const segs = 16;
    const grid: Vec3[][] = [];
    for (const [ly, shrink] of layers) {
      const row: Vec3[] = [];
      const rx = (w / 2) * shrink;
      const rz = (d / 2) * shrink;
      const cr = Math.min(bx, bz) * 1.4;
      for (let i = 0; i <= segs; i++) {
        const a = (i / segs) * Math.PI * 2;
        const ca = Math.cos(a);
        const sa = Math.sin(a);
        // 超椭圆圆角矩形（n=4）
        const sx = Math.sign(ca) * Math.pow(Math.abs(ca), 0.45);
        const sz = Math.sign(sa) * Math.pow(Math.abs(sa), 0.45);
        row.push(xform(sx * Math.max(cr, rx), ly, sz * Math.max(cr, rz)));
      }
      grid.push(row);
    }
    this.smoothGrid(grid, (_r, _c, centroid) => sub(centroid, center));
    // 顶面与底面封盖
    const topCenter = xform(0, h / 2, 0);
    const botCenter = xform(0, -h / 2, 0);
    const topN: Vec3 = [0, cp, sp];
    const botN: Vec3 = [0, -cp, -sp];
    const topRing = grid[grid.length - 1]!;
    const botRing = grid[0]!;
    for (let i = 0; i < segs; i++) {
      this.flatTri(topCenter, topRing[i]!, topRing[i + 1]!, topN, 2.5);
      this.flatTri(botCenter, botRing[i + 1]!, botRing[i]!, botN, 2.5);
    }
  }

  build(): MeshAsset {
    const count = this.positions.length / 3;
    const interleaved = new Float32Array(count * 8);
    for (let i = 0; i < count; i++) {
      interleaved[i * 8] = this.positions[i * 3]!;
      interleaved[i * 8 + 1] = this.positions[i * 3 + 1]!;
      interleaved[i * 8 + 2] = this.positions[i * 3 + 2]!;
      interleaved[i * 8 + 3] = this.normals[i * 3]!;
      interleaved[i * 8 + 4] = this.normals[i * 3 + 1]!;
      interleaved[i * 8 + 5] = this.normals[i * 3 + 2]!;
      interleaved[i * 8 + 6] = this.uvs[i * 2]!;
      interleaved[i * 8 + 7] = this.uvs[i * 2 + 1]!;
    }
    const indices = count > 65535 ? new Uint32Array(this.indices) : new Uint16Array(this.indices);
    return meshFromInterleaved(interleaved, indices).unwrap();
  }
}

/**
 * 构建带双色分区的外船壳 + 舷缘 + 内舱壁 + 自排水主甲板 + 封闭艉板。
 * 当 `splitMaterials = false` 时全部写入 `hull`（用于 `buildSkiffHull` 单网格校验）。
 */
function appendHullStructure(
  hull: BoatBatch,
  navy: BoatBatch,
  bottom: BoatBatch,
  ts: readonly number[],
  splitMaterials: boolean,
): void {
  const bBottom = splitMaterials ? bottom : hull;
  const bNavy = splitMaterials ? navy : hull;

  for (const side of [-1, 1] as const) {
    // 1) 深 V 船底外板（龙骨 → 舭部折角）
    const bottomGrid: Vec3[][] = [];
    for (const t of ts) {
      const p = hullParams(t);
      const yTop = splitMaterials ? Math.min(p.chineY, bottomPaintTopY(t)) : p.chineY;
      const row: Vec3[] = [];
      const steps = 4;
      for (let k = 0; k <= steps; k++) {
        const y = lerp(p.keelY, yTop, k / steps);
        row.push([side * outerXAtY(t, y), y, p.z]);
      }
      bottomGrid.push(row);
    }
    bBottom.smoothGrid(bottomGrid, () => [side * 0.65, -0.76, 0]);

    // 2) 若船艏舭部高于底漆上沿，在船底上方补齐白条与蓝舷的底面衔接段；
    //    若底漆上沿高于舭部（船中后段），在舭部以上继续涂底漆至 bottomPaintTopY(t)
    if (splitMaterials) {
      // 舭部以上、底漆上沿以下的一段外舷
      const lowerSideBottom: Vec3[][] = [];
      for (const t of ts) {
        const p = hullParams(t);
        const y0 = p.chineY;
        const y1 = Math.max(p.chineY, bottomPaintTopY(t));
        lowerSideBottom.push([
          [side * outerXAtY(t, y0), y0, p.z],
          [side * outerXAtY(t, y1), y1, p.z],
        ]);
      }
      bBottom.smoothGrid(lowerSideBottom, () => [side, 0.12, 0]);

      // 白色水线装饰细条（Boot Stripe）：从 bottomPaintTopY 到 bootStripeTopY
      const bootGrid: Vec3[][] = [];
      for (const t of ts) {
        const p = hullParams(t);
        const y0 = clamp(bottomPaintTopY(t), p.keelY, p.sheerY - 0.08);
        const y1 = clamp(bootStripeTopY(t), y0, p.sheerY - 0.06);
        bootGrid.push([
          [side * outerXAtY(t, y0), y0, p.z],
          [side * outerXAtY(t, y1), y1, p.z],
        ]);
      }
      hull.smoothGrid(bootGrid, () => [side, 0.12, 0]);

      // 海军蓝主舷侧外板：从 bootStripeTopY 到 navyTopY
      const navyGrid: Vec3[][] = [];
      for (const t of ts) {
        const p = hullParams(t);
        const y0 = clamp(bootStripeTopY(t), p.keelY, p.sheerY - 0.06);
        const y1 = Math.max(y0, navyTopY(t));
        const row: Vec3[] = [];
        for (let k = 0; k <= 4; k++) {
          const y = lerp(y0, y1, k / 4);
          row.push([side * outerXAtY(t, y), y, p.z]);
        }
        navyGrid.push(row);
      }
      bNavy.smoothGrid(navyGrid, () => [side, 0.16, 0]);

      // 外舷顶唇白胶衣收边：navyTopY → sheerY
      const lipGrid: Vec3[][] = [];
      for (const t of ts) {
        const p = hullParams(t);
        const y0 = Math.min(p.sheerY, navyTopY(t));
        lipGrid.push([
          [side * outerXAtY(t, y0), y0, p.z],
          [side * p.beam, p.sheerY, p.z],
        ]);
      }
      hull.smoothGrid(lipGrid, () => [side, 0.25, 0]);
    } else {
      // 单网格模式：舭部到舷缘整片平滑外舷
      const sideGrid: Vec3[][] = [];
      for (const t of ts) {
        const p = hullParams(t);
        const row: Vec3[] = [];
        for (let k = 0; k <= 5; k++) {
          const y = lerp(p.chineY, p.sheerY, k / 5);
          row.push([side * outerXAtY(t, y), y, p.z]);
        }
        sideGrid.push(row);
      }
      hull.smoothGrid(sideGrid, () => [side, 0.16, 0]);
    }

    // 3) 舷缘走道顶面（独立面组，法线严格朝 +Y，棱角锋利！）
    const gunwaleGrid: Vec3[][] = [];
    for (const t of ts) {
      const p = hullParams(t);
      gunwaleGrid.push([
        [side * p.beam, p.sheerY, p.z],
        [side * p.innerW, p.sheerY, p.z],
      ]);
    }
    hull.smoothGrid(gunwaleGrid, () => [0, 1, 0]);

    // 4) 内舱壁（独立面组，带轻微内收和底部脚趾凹槽）
    const innerWallGrid: Vec3[][] = [];
    for (const t of ts) {
      const p = hullParams(t);
      const floorY = Math.max(FLOOR_Y_M, p.keelY + 0.06);
      const innerBase = Math.max(0.006, Math.min(p.innerW - 0.04, outerXAtY(t, floorY) - 0.045));
      innerWallGrid.push([
        [side * p.innerW, p.sheerY, p.z],
        [side * (p.innerW - 0.015), lerp(floorY, p.sheerY, 0.45), p.z],
        [side * innerBase, floorY, p.z],
      ]);
    }
    hull.smoothGrid(innerWallGrid, () => [-side, 0.08, 0]);
  }

  // 5) 封闭自排水主舱甲板底面（严格位于 y >= FLOOR_Y_M = 0.42 m，零漏缝！）
  const floorGrid: Vec3[][] = [];
  for (const t of ts) {
    const p = hullParams(t);
    const floorY = Math.max(FLOOR_Y_M, p.keelY + 0.06);
    const w = Math.max(0.006, Math.min(p.innerW - 0.03, outerXAtY(t, floorY) - 0.035));
    floorGrid.push([
      [-w, floorY, p.z],
      [0, floorY, p.z],
      [w, floorY, p.z],
    ]);
  }
  hull.smoothGrid(floorGrid, () => [0, 1, 0], (_r, _c, p) => [p[0], p[2]]);

  // 6) 封闭船尾板（Transom，独立面组，法线严格朝 -Z）
  const p0 = hullParams(0);
  const z0 = p0.z;
  const f0 = FLOOR_Y_M;
  const inBase0 = Math.min(p0.innerW - 0.04, outerXAtY(0, f0) - 0.045);
  // 用左右对称梯形带精细填充船尾板（从龙骨 → 舭部 → 水线 → 舷缘）
  const transomYs = [p0.keelY, lerp(p0.keelY, p0.chineY, 0.5), p0.chineY, bottomPaintTopY(0), bootStripeTopY(0), navyTopY(0), p0.sheerY];
  for (let i = 0; i < transomYs.length - 1; i++) {
    const ya = transomYs[i]!;
    const yb = transomYs[i + 1]!;
    const xa = outerXAtY(0, ya);
    const xb = outerXAtY(0, yb);
    const target =
      !splitMaterials
        ? hull
        : yb <= bottomPaintTopY(0) + 1e-4
          ? bBottom
          : ya >= bootStripeTopY(0) - 1e-4 && yb <= navyTopY(0) + 1e-4
            ? bNavy
            : hull;
    target.flatQuad([-xa, ya, z0], [xa, ya, z0], [xb, yb, z0], [-xb, yb, z0], [0, 0, -1]);
  }
  // 船尾板内侧封墙（确保从船内看船尾封闭，不漏海面）
  hull.flatQuad(
    [-inBase0, f0, z0 + 0.06],
    [inBase0, f0, z0 + 0.06],
    [p0.innerW, p0.sheerY, z0 + 0.06],
    [-p0.innerW, p0.sheerY, z0 + 0.06],
    [0, 0, 1],
  );
  // 船尾板顶面封边
  hull.flatQuad(
    [-p0.beam, p0.sheerY, z0],
    [p0.beam, p0.sheerY, z0],
    [p0.innerW, p0.sheerY, z0 + 0.06],
    [-p0.innerW, p0.sheerY, z0 + 0.06],
    [0, 1, 0],
  );
}

/**
 * 船艏前抛投平台、艉部活饵箱与防浪挂机槽、防滑仿柚木甲板垫。
 */
function appendDecksAndBoxes(hull: BoatBatch, deck: BoatBatch, cushion: BoatBatch, dark: BoatBatch): void {
  // 1) 主舱防滑仿柚木甲板垫（在 z = STERN_BOX_Z1+0.08 .. BOW_DECK_Z0-0.06，四周留 6cm 白胶衣排水槽）
  const mainSteps = 16;
  const mainGrid: Vec3[][] = [];
  for (let i = 0; i <= mainSteps; i++) {
    const z = lerp(STERN_BOX_Z1 + 0.06, BOW_DECK_Z0 - 0.05, i / mainSteps);
    const t = tFromZ(z);
    const p = hullParams(t);
    const w = Math.max(0.1, Math.min(p.innerW - 0.09, outerXAtY(t, FLOOR_Y_M) - 0.10));
    mainGrid.push([
      [-w, FLOOR_Y_M + 0.008, z],
      [0, FLOOR_Y_M + 0.008, z],
      [w, FLOOR_Y_M + 0.008, z],
    ]);
  }
  deck.smoothGrid(mainGrid, () => [0, 1, 0], (_r, _c, p) => [p[0] * 1.15, p[2] * 0.55]);

  // 2) 前抛投甲板平台（z = BOW_DECK_Z0 .. 2.86，高度 BOW_DECK_Y_M = 0.68 m）
  const bowSteps = 14;
  const bowHullTop: Vec3[][] = [];
  const bowTeakTop: Vec3[][] = [];
  for (let i = 0; i <= bowSteps; i++) {
    const z = lerp(BOW_DECK_Z0, 2.84, i / bowSteps);
    const t = tFromZ(z);
    const p = hullParams(t);
    const wFull = Math.max(0.02, Math.min(p.innerW, outerXAtY(t, BOW_DECK_Y_M) - 0.02));
    const wPad = Math.max(0.01, wFull - 0.06);
    bowHullTop.push([
      [-wFull, BOW_DECK_Y_M, z],
      [0, BOW_DECK_Y_M, z],
      [wFull, BOW_DECK_Y_M, z],
    ]);
    if (z <= 2.48) {
      bowTeakTop.push([
        [-wPad, BOW_DECK_Y_M + 0.008, z],
        [0, BOW_DECK_Y_M + 0.008, z],
        [wPad, BOW_DECK_Y_M + 0.008, z],
      ]);
    }
  }
  hull.smoothGrid(bowHullTop, () => [0, 1, 0]);
  deck.smoothGrid(bowTeakTop, () => [0, 1, 0], (_r, _c, p) => [p[0] * 1.15, p[2] * 0.55]);

  // 前抛投平台后立壁（面向主舱 -Z）+ 中央舱门框线
  const bowFaceW = Math.min(hullParams(tFromZ(BOW_DECK_Z0)).innerW, outerXAtY(tFromZ(BOW_DECK_Z0), FLOOR_Y_M) - 0.02);
  hull.flatQuad(
    [-bowFaceW, FLOOR_Y_M, BOW_DECK_Z0],
    [bowFaceW, FLOOR_Y_M, BOW_DECK_Z0],
    [bowFaceW, BOW_DECK_Y_M, BOW_DECK_Z0],
    [-bowFaceW, BOW_DECK_Y_M, BOW_DECK_Z0],
    [0, 0, -1],
  );
  // 储物舱门盖板细节
  dark.box([0, (FLOOR_Y_M + BOW_DECK_Y_M) * 0.5, BOW_DECK_Z0 - 0.008], [0.44, 0.16, 0.015]);
  // 船艏锚舱盖板（略凸起 1.5cm）
  hull.box([0, BOW_DECK_Y_M + 0.012, 2.58], [0.36, 0.024, 0.34]);

  // 3) 贴合内舷曲线的软包护垫（Coaming Bolsters）与船艏 U 形弧面皮革坐垫（零外穿）
  const appendConformingBolster = (
    side: -1 | 1,
    z0: number,
    z1: number,
    yCenter: number,
    thickness: number,
    height: number,
    steps: number,
  ) => {
    const profileSegs = 8;
    const grid: Vec3[][] = [];
    const centers: Vec3[] = [];
    for (let i = 0; i <= steps; i++) {
      const z = lerp(z0, z1, i / steps);
      const t = tFromZ(z);
      const p = hullParams(t);
      const yBot = yCenter - height * 0.5;
      const yTop = yCenter + height * 0.5;
      // 取上下沿最小包络并向内留出 6cm 安全余量，绝对不穿出外船壳
      const maxX = Math.min(
        p.innerW - 0.015,
        outerXAtY(t, yBot) - 0.06,
        outerXAtY(t, yTop) - 0.06,
      );
      const xOuter = Math.max(thickness + 0.04, maxX);
      const xCenter = side * (xOuter - thickness * 0.5);
      centers.push([xCenter, yCenter, z]);
      const ring: Vec3[] = [];
      for (let j = 0; j <= profileSegs; j++) {
        const ang = (j / profileSegs) * Math.PI * 2;
        const dx = Math.cos(ang) * (thickness * 0.5);
        const dy = Math.sin(ang) * (height * 0.5);
        ring.push([xCenter + dx, yCenter + dy, z]);
      }
      grid.push(ring);
    }
    cushion.smoothGrid(
      grid,
      (r, _c, centroid) => {
        const c0 = centers[Math.min(r, centers.length - 1)]!;
        return [centroid[0] - c0[0], centroid[1] - c0[1], 0];
      },
      (_r, c, pt) => [pt[2] * 1.4, c / profileSegs],
    );
    // 前后端盖
    for (const endIdx of [0, steps]) {
      const ring = grid[endIdx]!;
      const c0 = centers[endIdx]!;
      const nz = endIdx === 0 ? -1 : 1;
      for (let j = 0; j < profileSegs; j++) {
        cushion.flatTri(c0, ring[j]!, ring[j + 1]!, [0, 0, nz], 1.5);
      }
    }
  };

  const appendConformingBowSeat = (
    side: -1 | 1,
    z0: number,
    z1: number,
    yBase: number,
    height: number,
    steps: number,
  ) => {
    const profileSegs = 10;
    const grid: Vec3[][] = [];
    const centers: Vec3[] = [];
    for (let i = 0; i <= steps; i++) {
      const u = i / steps;
      const z = lerp(z0, z1, u);
      const t = tFromZ(z);
      const p = hullParams(t);
      const yTop = yBase + height;
      const xOuter = Math.max(
        0.26,
        Math.min(p.innerW - 0.04, outerXAtY(t, yBase) - 0.075, outerXAtY(t, yTop) - 0.075),
      );
      const padW = Math.min(0.38, Math.max(0.18, xOuter - 0.22));
      const xInner = Math.max(0.16, xOuter - padW);
      const xMid = side * ((xOuter + xInner) * 0.5);
      const rx = (xOuter - xInner) * 0.5;
      const ry = height * 0.5;
      const yMid = yBase + ry;
      centers.push([xMid, yMid, z]);
      const ring: Vec3[] = [];
      for (let j = 0; j <= profileSegs; j++) {
        const ang = (j / profileSegs) * Math.PI * 2;
        // 超椭圆圆角垫截面（顶平边圆，像真实游艇皮革坐垫）
        const ca = Math.cos(ang);
        const sa = Math.sin(ang);
        const sx = Math.sign(ca) * Math.pow(Math.abs(ca), 0.55);
        const sy = Math.sign(sa) * Math.pow(Math.abs(sa), 0.55);
        ring.push([xMid + sx * rx, yMid + sy * ry, z]);
      }
      grid.push(ring);
    }
    cushion.smoothGrid(
      grid,
      (r, _c, centroid) => {
        const c0 = centers[Math.min(r, centers.length - 1)]!;
        return [centroid[0] - c0[0], centroid[1] - c0[1], 0];
      },
      (_r, _c, pt) => [pt[0] * 1.6, pt[2] * 1.6],
    );
    for (const endIdx of [0, steps]) {
      const ring = grid[endIdx]!;
      const c0 = centers[endIdx]!;
      const nz = endIdx === 0 ? -1 : 1;
      for (let j = 0; j < profileSegs; j++) {
        cushion.flatTri(c0, ring[j]!, ring[j + 1]!, [0, 0, nz], 1.5);
      }
    }
  };

  for (const side of [-1, 1] as const) {
    // 船艏左右贴合弧面坐垫
    appendConformingBowSeat(side, 1.24, 2.08, BOW_DECK_Y_M + 0.008, 0.082, 10);
    // 船艏内舷贴合软包靠背（Coaming Bolster，严格内缩不穿壳）
    appendConformingBolster(side, 1.24, 2.02, BOW_DECK_Y_M + 0.16, 0.068, 0.135, 10);
    // 主舱两侧内舷贴合靠膝垫（钓鱼顶竿护腿软包）
    appendConformingBolster(side, -1.78, 0.68, FLOOR_Y_M + 0.30, 0.068, 0.125, 14);
  }
  // 船艏前端中央贴合填充坐垫（按前缘实际船宽裁切，绝不穿壳）
  const bowFrontZ0 = 2.06;
  const bowFrontZ1 = 2.38;
  const bowFrontHalfW = Math.max(
    0.16,
    Math.min(
      hullParams(tFromZ(bowFrontZ1)).innerW - 0.05,
      outerXAtY(tFromZ(bowFrontZ1), BOW_DECK_Y_M + 0.08) - 0.09,
    ),
  );
  cushion.roundedPad(
    [0, BOW_DECK_Y_M + 0.048, (bowFrontZ0 + bowFrontZ1) * 0.5],
    [bowFrontHalfW * 2, 0.082, bowFrontZ1 - bowFrontZ0],
    0.026,
  );

  // 4) 艉部结构：左右活饵舱箱体 + 中央挂机防浪槽（Splashwell）
  const pStern = hullParams(tFromZ(STERN_BOX_Z1));
  const sternInW = Math.min(pStern.innerW, outerXAtY(tFromZ(STERN_BOX_Z1), FLOOR_Y_M) - 0.02);
  const wellHalfW = 0.48;
  // 艉部前立壁（朝 +Z 面向主舱）
  hull.flatQuad(
    [-sternInW, FLOOR_Y_M, STERN_BOX_Z1],
    [sternInW, FLOOR_Y_M, STERN_BOX_Z1],
    [sternInW, STERN_BOX_Y_M, STERN_BOX_Z1],
    [-sternInW, STERN_BOX_Y_M, STERN_BOX_Z1],
    [0, 0, 1],
  );
  // 左右活饵舱顶面 & 内侧壁
  for (const side of [-1, 1] as const) {
    const xInner = side * wellHalfW;
    const xOuterA = side * sternInW;
    const xOuterB = side * hullParams(0).innerW;
    const zBack = -LENGTH_M / 2 + 0.06;
    hull.flatQuad(
      [xInner, STERN_BOX_Y_M, STERN_BOX_Z1],
      [xOuterA, STERN_BOX_Y_M, STERN_BOX_Z1],
      [xOuterB, STERN_BOX_Y_M, zBack],
      [xInner, STERN_BOX_Y_M, zBack],
      [0, 1, 0],
    );
    // 活饵舱顶防滑垫
    const cx = side * (wellHalfW + (sternInW - wellHalfW) * 0.5);
    const cw = Math.max(0.18, sternInW - wellHalfW - 0.09);
    deck.box([cx, STERN_BOX_Y_M + 0.008, (STERN_BOX_Z1 + zBack) * 0.5], [cw, 0.012, Math.abs(STERN_BOX_Z1 - zBack) - 0.12]);
    // 挂机槽内侧壁
    hull.flatQuad(
      [xInner, SPLASHWELL_Y_M, STERN_BOX_Z1],
      [xInner, SPLASHWELL_Y_M, zBack],
      [xInner, STERN_BOX_Y_M, zBack],
      [xInner, STERN_BOX_Y_M, STERN_BOX_Z1],
      [-side, 0, 0],
    );
  }
  // 挂机防浪槽底面（y = SPLASHWELL_Y_M = 0.56 m > 0，同样严密高出水面！）
  const zWellBack = -LENGTH_M / 2 + 0.06;
  hull.flatQuad(
    [-wellHalfW, SPLASHWELL_Y_M, STERN_BOX_Z1],
    [wellHalfW, SPLASHWELL_Y_M, STERN_BOX_Z1],
    [wellHalfW, SPLASHWELL_Y_M, zWellBack],
    [-wellHalfW, SPLASHWELL_Y_M, zWellBack],
    [0, 1, 0],
  );
  // 挂机槽前挡浪堰（厚 6cm）
  hull.box([0, (SPLASHWELL_Y_M + STERN_BOX_Y_M) * 0.5, STERN_BOX_Z1 + 0.03], [wellHalfW * 2, STERN_BOX_Y_M - SPLASHWELL_Y_M, 0.06]);

  // 艉部折叠皮革长椅（靠在艉箱前壁）
  cushion.roundedPad([0, STERN_BOX_Y_M + 0.01, STERN_BOX_Z1 + 0.22], [1.14, 0.085, 0.36], 0.024);
  cushion.roundedPad([0, STERN_BOX_Y_M + 0.20, STERN_BOX_Z1 + 0.05], [1.14, 0.24, 0.075], 0.022, -0.14);
}

/**
 * 全周黑色橡胶护舷防撞条（严格沿真实 3D 船舷放样，绝不穿模悬空！）+ 中心亮银不锈钢嵌条。
 */
function appendRubRail(rubRail: BoatBatch, stainless: BoatBatch, ts: readonly number[]): void {
  // 构造闭环：左舷从船尾到船艏 → 右舷从船艏回船尾 → 船尾板顶沿
  const outerPts: Vec3[] = [];
  const insertPts: Vec3[] = [];
  for (let i = 0; i < ts.length; i++) {
    const p = hullParams(ts[i]!);
    outerPts.push([-(p.beam + 0.014), p.sheerY - 0.02, p.z]);
    insertPts.push([-(p.beam + 0.034), p.sheerY - 0.02, p.z]);
  }
  for (let i = ts.length - 2; i >= 0; i--) {
    const p = hullParams(ts[i]!);
    outerPts.push([p.beam + 0.014, p.sheerY - 0.02, p.z]);
    insertPts.push([p.beam + 0.034, p.sheerY - 0.02, p.z]);
  }
  // 沿船尾板闭合
  const p0 = hullParams(0);
  outerPts.push([p0.beam * 0.5, p0.sheerY - 0.02, p0.z - 0.014]);
  outerPts.push([0, p0.sheerY - 0.02, p0.z - 0.016]);
  outerPts.push([-p0.beam * 0.5, p0.sheerY - 0.02, p0.z - 0.014]);
  outerPts.push(outerPts[0]!);

  insertPts.push([p0.beam * 0.5, p0.sheerY - 0.02, p0.z - 0.032]);
  insertPts.push([0, p0.sheerY - 0.02, p0.z - 0.034]);
  insertPts.push([-p0.beam * 0.5, p0.sheerY - 0.02, p0.z - 0.032]);
  insertPts.push(insertPts[0]!);

  rubRail.tubePath(outerPts, 0.026, 8, true);
  stainless.tubePath(insertPts, 0.008, 6, true);
}

/**
 * 流线中控台（Center Console）：
 * - 梯形流线主体 + 一体化前座软包；
 * - 防眩深灰斜切仪表盘 + 双联发光海图仪屏幕 + 磁罗盘 + 双油门杆 + 三辐不锈钢海钓方向盘；
 * - 三面环绕有色亚克力挡风玻璃 + 顶部不锈钢扶手。
 */
function appendCenterConsole(
  hull: BoatBatch,
  cushion: BoatBatch,
  dark: BoatBatch,
  screen: BoatBatch,
  amber: BoatBatch,
  stainless: BoatBatch,
  windshield: BoatBatch,
): void {
  const y0 = FLOOR_Y_M;
  const yTop = y0 + 0.96;
  const wBot = 0.44;
  const wTop = 0.39;
  const zRearBot = -0.56;
  const zRearTop = -0.44;
  const zFrontBot = 0.62;
  const zFrontTop = 0.46;

  // 1) 中控台外壳（平滑倒梯形流线机身）
  // 后壁（驾驶侧，略向前倾）
  hull.flatQuad([-wBot, y0, zRearBot], [wBot, y0, zRearBot], [wTop, yTop - 0.24, zRearTop], [-wTop, yTop - 0.24, zRearTop], [0, 0, -1]);
  // 仪表斜台（朝向驾驶员 -Z 上方）
  const zDashTop = -0.18;
  hull.flatQuad([-wTop, yTop - 0.24, zRearTop], [wTop, yTop - 0.24, zRearTop], [wTop, yTop, zDashTop], [-wTop, yTop, zDashTop], [0, 0.68, -0.73]);
  // 顶盖平台
  hull.flatQuad([-wTop, yTop, zDashTop], [wTop, yTop, zDashTop], [wTop, yTop, zFrontTop], [-wTop, yTop, zFrontTop], [0, 1, 0]);
  // 前倾前脸
  hull.flatQuad([-wBot, y0, zFrontBot], [wBot, y0, zFrontBot], [wTop, yTop, zFrontTop], [-wTop, yTop, zFrontTop], [0, 0.2, 0.98]);
  // 左右侧板
  for (const side of [-1, 1] as const) {
    hull.flatQuad(
      [side * wBot, y0, zRearBot],
      [side * wBot, y0, zFrontBot],
      [side * wTop, yTop, zFrontTop],
      [side * wTop, yTop - 0.24, zRearTop],
      [side, 0.05, 0],
    );
    hull.flatTri(
      [side * wTop, yTop - 0.24, zRearTop],
      [side * wTop, yTop, zFrontTop],
      [side * wTop, yTop, zDashTop],
      [side, 0.05, 0],
    );
  }
  // 中控台侧边储物门框线
  dark.box([wBot - 0.015, y0 + 0.36, 0.04], [0.02, 0.48, 0.46]);

  // 2) 中控台前向双人一体软包座（Forward Console Seat）
  hull.box([0, y0 + 0.19, zFrontBot + 0.18], [0.78, 0.38, 0.38]);
  cushion.roundedPad([0, y0 + 0.41, zFrontBot + 0.20], [0.76, 0.08, 0.38], 0.024);
  cushion.roundedPad([0, y0 + 0.68, zFrontBot - 0.02], [0.72, 0.38, 0.075], 0.022, 0.16);
  // 前座两侧小不锈钢扶手
  for (const side of [-1, 1] as const) {
    stainless.tubePath(
      [
        [side * 0.39, y0 + 0.42, zFrontBot + 0.02],
        [side * 0.39, y0 + 0.56, zFrontBot + 0.05],
        [side * 0.39, y0 + 0.56, zFrontBot + 0.30],
        [side * 0.39, y0 + 0.42, zFrontBot + 0.32],
      ],
      0.012,
      8,
    );
  }

  // 3) 防眩深灰仪表盘 + 双联海图仪声呐屏 + 磁罗盘 + 双油门杆
  const dashMidY = yTop - 0.11;
  const dashMidZ = (zRearTop + zDashTop) * 0.5;
  const dashPitch = Math.atan2(zDashTop - zRearTop, 0.24); // ~0.82 rad
  dark.box([0, dashMidY, dashMidZ - 0.012], [0.72, 0.28, 0.026], dashPitch);
  addInstruments({ screen, amber, hull, stainless, console_dark: dark }, dashMidY, dashMidZ - 0.026, dashPitch);
  // 顶置球形海事磁罗盘
  dark.tube([0, yTop, 0.08], [0, yTop + 0.045, 0.08], 0.055, 0.048, 14);
  windshield.ellipsoid([0, yTop + 0.052, 0.08], [0.048, 0.042, 0.048], 14, 10);
  // 两个嵌入式不锈钢杯架
  for (const cx of [-0.30, 0.30] as const) {
    stainless.tube([cx, yTop - 0.01, -0.08], [cx, yTop + 0.012, -0.08], 0.042, 0.042, 12);
    dark.tube([cx, yTop - 0.005, -0.08], [cx, yTop + 0.014, -0.08], 0.034, 0.034, 10);
  }

  // 4) 三辐不锈钢海钓方向盘（面向驾驶员，位于仪表台左侧）
  const wheelC: Vec3 = [-0.16, yTop - 0.22, zRearTop - 0.11];
  const wPitch = 0.55; // 方向盘倾角
  const cwp = Math.cos(wPitch);
  const swp = Math.sin(wPitch);
  const wLocal = (lx: number, ly: number, lz: number): Vec3 => [
    wheelC[0] + lx,
    wheelC[1] + ly * cwp - lz * swp,
    wheelC[2] + ly * swp + lz * cwp,
  ];
  // 舵机轴座
  stainless.tube(wLocal(0, 0, 0.10), wLocal(0, 0, -0.02), 0.036, 0.032, 12);
  // 方向盘外环（半径 0.165 m）
  const rimPts: Vec3[] = [];
  const rimSegs = 24;
  for (let i = 0; i <= rimSegs; i++) {
    const a = (i / rimSegs) * Math.PI * 2;
    rimPts.push(wLocal(Math.cos(a) * 0.165, Math.sin(a) * 0.165, -0.02));
  }
  stainless.tubePath(rimPts, 0.013, 8, true);
  // 三根辐条 + 快速助力旋钮
  for (let s = 0; s < 3; s++) {
    const a = (s * Math.PI * 2) / 3 + Math.PI / 6;
    stainless.tube(wLocal(0, 0, -0.01), wLocal(Math.cos(a) * 0.16, Math.sin(a) * 0.16, -0.02), 0.010, 0.008, 8);
  }
  stainless.tube(wLocal(0.11, 0.11, -0.02), wLocal(0.11, 0.11, -0.065), 0.014, 0.016, 10);

  // 5) 双电控油门/换挡推杆（位于仪表台右侧）
  const thrBase: Vec3 = [0.27, yTop - 0.15, zRearTop - 0.02];
  stainless.box(thrBase, [0.10, 0.04, 0.12], 0.35);
  for (const dx of [-0.022, 0.022] as const) {
    const top: Vec3 = [thrBase[0] + dx, thrBase[1] + 0.14, thrBase[2] + 0.05];
    stainless.tube([thrBase[0] + dx, thrBase[1], thrBase[2]], top, 0.007, 0.006, 8);
    dark.ellipsoid(top, [0.016, 0.018, 0.022], 10, 8);
  }

  // 6) 三面环绕有色亚克力挡风玻璃 + 顶部不锈钢扶手环
  const wsH = 0.35;
  const wsZFrontBot = zFrontTop - 0.04;
  const wsZFrontTop = wsZFrontBot - 0.15;
  const wsZSideBot = -0.06;
  const wsZSideTop = wsZSideBot - 0.09;
  const wsW = wTop - 0.015;
  // 前挡风片
  windshield.flatQuad(
    [-wsW, yTop, wsZFrontBot],
    [wsW, yTop, wsZFrontBot],
    [wsW * 0.94, yTop + wsH, wsZFrontTop],
    [-wsW * 0.94, yTop + wsH, wsZFrontTop],
    [0, 0.38, 0.92],
  );
  // 左右侧翼挡风片
  for (const side of [-1, 1] as const) {
    windshield.flatQuad(
      [side * wsW, yTop, wsZSideBot],
      [side * wsW, yTop, wsZFrontBot],
      [side * wsW * 0.94, yTop + wsH, wsZFrontTop],
      [side * wsW * 0.94, yTop + wsH * 0.85, wsZSideTop],
      [side, 0.15, 0],
    );
  }
  // 挡风玻璃外围不锈钢扶手管
  stainless.tubePath(
    [
      [-wsW - 0.02, yTop + 0.02, wsZSideBot - 0.06],
      [-wsW - 0.01, yTop + wsH * 0.88, wsZSideTop - 0.03],
      [-wsW * 0.94, yTop + wsH + 0.02, wsZFrontTop - 0.01],
      [wsW * 0.94, yTop + wsH + 0.02, wsZFrontTop - 0.01],
      [wsW + 0.01, yTop + wsH * 0.88, wsZSideTop - 0.03],
      [wsW + 0.02, yTop + 0.02, wsZSideBot - 0.06],
    ],
    0.013,
    8,
  );
}

/**
 * 专业 T-Top 不锈钢管架 + 流线微拱玻璃钢硬顶 + 雷达圆罩 + 5 支火箭筒竿架 + VHF 天线 + 航行灯 + 斜插海钓竿。
 */
function appendTTopAndElectronics(parts: Record<DockedBoatPartKey, BoatBatch>): void {
  const { hull, navy, console_dark: dark, stainless, nav_red: navRed, nav_green: navGreen, nav_white: navWhite, rod } = parts;
  const yDeck = FLOOR_Y_M;
  const yRoof = yDeck + 1.74;

  // 1) 四根带折弯与底座法兰的主不锈钢立柱
  for (const side of [-1, 1] as const) {
    // 前立柱：贴近中控台前角微外扩向上
    const fPts: Vec3[] = [
      [side * 0.45, yDeck, 0.48],
      [side * 0.43, 1.36, 0.42],
      [side * 0.56, 1.88, 0.36],
      [side * 0.62, yRoof - 0.02, 0.32],
    ];
    stainless.tubePath(fPts, 0.021, 10);
    // 后立柱
    const rPts: Vec3[] = [
      [side * 0.48, yDeck, -0.52],
      [side * 0.45, 1.36, -0.46],
      [side * 0.58, 1.88, -0.54],
      [side * 0.64, yRoof - 0.02, -0.60],
    ];
    stainless.tubePath(rPts, 0.021, 10);
    // 底座法兰
    stainless.tube([side * 0.45, yDeck, 0.48], [side * 0.45, yDeck + 0.025, 0.48], 0.048, 0.044, 10);
    stainless.tube([side * 0.48, yDeck, -0.52], [side * 0.48, yDeck + 0.025, -0.52], 0.048, 0.044, 10);
    // 侧面加强斜撑与上纵梁
    stainless.tube([side * 0.44, 1.38, 0.42], [side * 0.58, 1.88, -0.54], 0.014, 0.014, 8);
    stainless.tube([side * 0.62, yRoof - 0.03, 0.55], [side * 0.64, yRoof - 0.03, -0.92], 0.017, 0.017, 8);
  }
  // 前后横向撑梁
  stainless.tube([-0.62, yRoof - 0.03, 0.32], [0.62, yRoof - 0.03, 0.32], 0.017, 0.017, 8);
  stainless.tube([-0.64, yRoof - 0.03, -0.60], [0.64, yRoof - 0.03, -0.60], 0.017, 0.017, 8);
  stainless.tube([-0.64, yRoof - 0.03, -0.92], [0.64, yRoof - 0.03, -0.92], 0.017, 0.017, 8);

  // 2) 顶下电子设备盒（Overhead Electronics Box）
  addMarineRadio(parts, yRoof);

  // 3) 流线型微拱玻璃钢硬顶（白胶衣顶面 + 防眩海军蓝底面 + 圆润厚檐边）
  const zStations = [-1.06, -0.82, -0.35, 0.18, 0.56, 0.78];
  const halfWidths = [0.80, 0.84, 0.84, 0.80, 0.72, 0.56];
  const roofThick = 0.052;
  const xCols = 8;

  const topGrid: Vec3[][] = [];
  const botGrid: Vec3[][] = [];
  for (let zi = 0; zi < zStations.length; zi++) {
    const z = zStations[zi]!;
    const hw = halfWidths[zi]!;
    const zFrac = (z + 1.06) / (0.78 + 1.06);
    const crownZ = Math.sin(zFrac * Math.PI) * 0.025;
    const topRow: Vec3[] = [];
    const botRow: Vec3[] = [];
    for (let xi = 0; xi <= xCols; xi++) {
      const u = (xi / xCols) * 2 - 1; // -1 .. +1
      const x = u * hw;
      const camber = (1 - u * u) * 0.055 + crownZ;
      const edgeTaper = Math.sqrt(Math.max(0.18, 1 - u * u * 0.75));
      topRow.push([x, yRoof + camber + roofThick * 0.5 * edgeTaper, z]);
      botRow.push([x, yRoof + camber - roofThick * 0.5 * edgeTaper, z]);
    }
    topGrid.push(topRow);
    botGrid.push(botRow);
  }
  hull.smoothGrid(topGrid, () => [0, 1, 0]);
  navy.smoothGrid(botGrid, () => [0, -1, 0]);

  // 硬顶四周收边檐口
  for (let zi = 0; zi < zStations.length - 1; zi++) {
    for (const edge of [0, xCols]) {
      navy.tube(topGrid[zi]![edge]!, topGrid[zi + 1]![edge]!, finish.hardtop.edge);
    }
    // 左边
    hull.flatQuad(botGrid[zi]![0]!, topGrid[zi]![0]!, topGrid[zi + 1]![0]!, botGrid[zi + 1]![0]!, [-1, 0, 0]);
    // 右边
    hull.flatQuad(botGrid[zi]![xCols]!, botGrid[zi + 1]![xCols]!, topGrid[zi + 1]![xCols]!, topGrid[zi]![xCols]!, [1, 0, 0]);
  }
  for (let xi = 0; xi < xCols; xi++) {
    // 后沿
    hull.flatQuad(botGrid[0]![xi]!, botGrid[0]![xi + 1]!, topGrid[0]![xi + 1]!, topGrid[0]![xi]!, [0, 0, -1]);
    // 前沿
    const last = zStations.length - 1;
    hull.flatQuad(botGrid[last]![xi]!, topGrid[last]![xi]!, topGrid[last]![xi + 1]!, botGrid[last]![xi + 1]!, [0, 0, 1]);
  }

  // 4) 顶置白色海事雷达圆罩（Marine Radome）+ 铝合金斜支座
  stainless.box([0, yRoof + 0.13, 0.18], [0.16, 0.12, 0.22], 0.18);
  hull.ellipsoid([0, yRoof + 0.23, 0.20], [0.27, 0.085, 0.27], 20, 12);
  dark.tube([0, yRoof + 0.215, 0.20], [0, yRoof + 0.235, 0.20], 0.268, 0.268, 20, false, false);

  const radarY = yRoof + finish.hardtop.radomeY;
  navy.tube([0, radarY, .20], [0, radarY + finish.hardtop.band, .20],
    finish.hardtop.radius, finish.hardtop.radius, finish.motor.segments, false, false);
  // 5) 后沿 5 支斜向火箭筒竿架（Rocket Launchers）+ 其中 3 支插着修长海钓竿
  for (let i = 0; i < 5; i++) {
    const rx = -0.54 + i * 0.27;
    const base: Vec3 = [rx, yRoof + 0.02, -1.03];
    const tip: Vec3 = [rx, yRoof + 0.24, -1.14];
    stainless.tube(base, tip, 0.022, 0.024, 10);
    // 隔一支插一根海钓竿（3 支，视觉丰满而不杂乱）
    if (i === 0 || i === 2 || i === 4) {
      const rodTip: Vec3 = [rx * 1.08, yRoof + 1.48, -1.78];
      rod.tube(base, rodTip, 0.013, 0.004, 8);
      // 纺车轮小剪影
      dark.ellipsoid([rx * 1.01, yRoof + 0.34, -1.19], [0.025, 0.035, 0.04], 8, 6);
    }
  }

  // 6) 后顶锚灯桅杆 + 右后 VHF 通信天线 + 左右前角红绿航行灯
  stainless.tube([0, yRoof + 0.08, -0.82], [0, yRoof + 0.42, -0.88], 0.010, 0.008, 8);
  navWhite.ellipsoid([0, yRoof + 0.44, -0.885], [0.024, 0.032, 0.024], 10, 8);
  // VHF 天线（微微后倾）
  stainless.tube([0.62, yRoof + 0.05, -0.78], [0.68, yRoof + 1.55, -1.15], 0.009, 0.003, 6);
  // 红绿航行舷灯（左红右绿）
  navRed.ellipsoid([-0.68, yRoof + 0.03, 0.56], [0.032, 0.022, 0.055], 10, 8);
  navGreen.ellipsoid([0.68, yRoof + 0.03, 0.56], [0.032, 0.022, 0.055], 10, 8);
}

/**
 * 双人驾驶靠椅（Leaning Post）+ 船用保温渔获冰桶（Cooler Box）。
 */
function appendLeaningPost(hull: BoatBatch, cushion: BoatBatch, dark: BoatBatch, stainless: BoatBatch, navy: BoatBatch): void {
  const y0 = FLOOR_Y_M;
  const zC = -1.04;
  const w = 0.46;

  // 不锈钢管脚架与扶手
  for (const side of [-1, 1] as const) {
    stainless.tube([side * w, y0, zC - 0.16], [side * w, y0 + 0.62, zC - 0.14], 0.017, 0.017, 8);
    stainless.tube([side * w, y0, zC + 0.16], [side * w, y0 + 0.62, zC + 0.14], 0.017, 0.017, 8);
    stainless.tube([side * w, y0 + 0.62, zC - 0.18], [side * w, y0 + 0.62, zC + 0.18], 0.017, 0.017, 8);
    // 靠背弯管
    stainless.tube([side * (w - 0.04), y0 + 0.64, zC - 0.15], [side * (w - 0.04), y0 + 0.94, zC - 0.22], 0.015, 0.015, 8);
  }
  // 折叠脚踏杆（朝向前方中控台）
  stainless.tube([-w, y0 + 0.18, zC + 0.24], [w, y0 + 0.18, zC + 0.24], 0.014, 0.014, 8);
  stainless.tube([-w, y0 + 0.18, zC + 0.16], [-w, y0 + 0.18, zC + 0.24], 0.012, 0.012, 6);
  stainless.tube([w, y0 + 0.18, zC + 0.16], [w, y0 + 0.18, zC + 0.24], 0.012, 0.012, 6);

  // 厚实双人皮革坐垫 & 腰靠背
  cushion.roundedPad([0, y0 + 0.67, zC], [0.96, 0.11, 0.38], 0.03);
  const { padWidth, padHeight, padDepth, pitch } = finish.hardtop;
  const back: Vec3 = [0, y0 + 0.90, zC - 0.20];
  cushion.roundedPad(back, [padWidth, padHeight, padDepth], 0.026, pitch);
  dressBench(navy, back[1], back[2]);

  // 靠背后 4 支不锈钢副竿插
  for (let i = 0; i < 4; i++) {
    const rx = -0.30 + i * 0.20;
    stainless.tube([rx, y0 + 0.56, zC - 0.23], [rx, y0 + 0.78, zC - 0.27], 0.019, 0.021, 8);
  }

  // 座下船用白色保温渔获冰桶（Marine Cooler Box）
  hull.box([0, y0 + 0.21, zC - 0.01], [0.76, 0.40, 0.36]);
  dark.box([0, y0 + 0.415, zC - 0.01], [0.78, 0.03, 0.38]);
  for (const lx of [-0.24, 0.24] as const) {
    dark.box([lx, y0 + 0.34, zC - 0.195], [0.04, 0.08, 0.02]);
  }
}

/**
 * 逼真双 150HP 现代四冲程舷外机（流线放样整流罩 + 银色侧翼饰条 + 液压挂架 + 锥形腿 + 防空化板 + 鱼雷齿轮箱 + 三叶螺旋桨）。
 */
function appendTwinOutboards(parts: Record<DockedBoatPartKey, BoatBatch>): void {
  const { motor_cowl: cowl, stainless, console_dark: dark } = parts;
  const zTransom = -LENGTH_M / 2;

  for (const side of [-1, 1] as const) {
    const cx = side * 0.35;

    // 1) 艉板液压挂载支架 + 双液压顶升缸
    dark.box([cx, 0.68, zTransom - 0.06], [0.22, 0.32, 0.12]);
    stainless.tube([cx - 0.07, 0.54, zTransom - 0.08], [cx - 0.07, 0.74, zTransom - 0.16], 0.018, 0.018, 8);
    stainless.tube([cx + 0.07, 0.54, zTransom - 0.08], [cx + 0.07, 0.74, zTransom - 0.16], 0.018, 0.018, 8);

    // 2) 流线型发动机整流罩（Cowling：多断面平滑椭圆放样，前高后斜收流线！）
    // 每一层：[y, rx, rzFront, rzBack]
    const cowlSlices: readonly [number, number, number, number][] = [
      [0.74, 0.135, 0.19, 0.25],
      [0.84, 0.165, 0.23, 0.30],
      [0.98, 0.175, 0.25, 0.31],
      [1.14, 0.168, 0.25, 0.29],
      [1.26, 0.142, 0.22, 0.25],
      [1.33, 0.095, 0.16, 0.18],
      [1.36, 0.032, 0.06, 0.07],
    ];
    const czBase = zTransom - 0.26;
    const segs = finish.motor.segments;
    const cowlGrid: Vec3[][] = [];
    for (const [y, rx, rzf, rzb] of cowlSlices) {
      const row: Vec3[] = [];
      for (let i = 0; i <= segs; i++) {
        const a = (i / segs) * Math.PI * 2;
        const ca = Math.cos(a);
        const sa = Math.sin(a);
        const rz = sa >= 0 ? rzf : rzb;
        row.push([cx + ca * rx, y, czBase + sa * rz]);
      }
      cowlGrid.push(row);
    }
    cowl.smoothGrid(cowlGrid, (r, _c, centroid) => sub(centroid, [cx, cowlSlices[r]![0], czBase]));
    // 整流罩底封盖 & 顶封盖
    const botRing = cowlGrid[0]!;
    const topRing = cowlGrid[cowlGrid.length - 1]!;
    for (let i = 0; i < segs; i++) {
      cowl.flatTri([cx, 0.74, czBase], botRing[i + 1]!, botRing[i]!, [0, -1, 0]);
      cowl.flatTri([cx, 1.365, czBase], topRing[i]!, topRing[i + 1]!, [0, 1, 0]);
    }
    dressMotor(parts, cx, czBase, cowlSlices);

    // 3) 流线水滴形排气管中腿（Midsection Leg，从整流罩延伸入水）
    const legSlices: readonly [number, number, number][] = [
      [0.75, 0.095, 0.17],
      [0.50, 0.072, 0.15],
      [0.24, 0.058, 0.14],
      [0.08, 0.054, 0.15],
    ];
    const legGrid: Vec3[][] = [];
    for (const [y, rx, rz] of legSlices) {
      const row: Vec3[] = [];
      for (let i = 0; i <= 12; i++) {
        const a = (i / 12) * Math.PI * 2;
        row.push([cx + Math.cos(a) * rx, y, czBase - 0.04 + Math.sin(a) * rz]);
      }
      legGrid.push(row);
    }
    cowl.smoothGrid(legGrid, (r, _c, centroid) => sub(centroid, [cx, legSlices[r]![0], czBase - 0.04]));

    // 4) 水平防空化板（Anti-Ventilation Plate）
    cowl.box([cx, 0.09, czBase - 0.06], [0.22, 0.018, 0.34]);

    // 5) 水下鱼雷齿轮箱（Lower Unit Torpedo）+ 底部尾舵鳍（Skeg）
    cowl.ellipsoid([cx, -0.02, czBase - 0.04], [0.058, 0.058, 0.22], 14, 10);
    // 尾舵鳍（梯形薄片）
    cowl.box([cx, -0.13, czBase - 0.06], [0.016, 0.17, 0.16], 0.22);

    // 6) 三叶不锈钢螺旋桨（3-Blade Propeller）
    const propCenter: Vec3 = [cx, -0.02, czBase - 0.27];
    stainless.tube([cx, -0.02, czBase - 0.20], [cx, -0.02, czBase - 0.31], 0.040, 0.030, 12);
    for (let b = 0; b < 3; b++) {
      const ang = (b * Math.PI * 2) / 3 + (side > 0 ? 0.35 : -0.15);
      const dirX = Math.cos(ang);
      const dirY = Math.sin(ang);
      const tanX = -dirY;
      const tanY = dirX;
      const rIn = 0.032;
      const rMid = 0.095;
      const rOut = 0.138;
      // 带真实螺距扭转的桨叶前后表面
      const p0: Vec3 = [propCenter[0] + dirX * rIn, propCenter[1] + dirY * rIn, propCenter[2]];
      const p1: Vec3 = [propCenter[0] + dirX * rMid + tanX * 0.042, propCenter[1] + dirY * rMid + tanY * 0.042, propCenter[2] - 0.022];
      const p2: Vec3 = [propCenter[0] + dirX * rOut + tanX * 0.012, propCenter[1] + dirY * rOut + tanY * 0.012, propCenter[2] - 0.008];
      const p3: Vec3 = [propCenter[0] + dirX * rMid - tanX * 0.036, propCenter[1] + dirY * rMid - tanY * 0.036, propCenter[2] + 0.020];
      // 双面加厚 6mm，保证任意角度渲染都有金属反光
      const zOff: Vec3 = [0, 0, -0.004];
      const p0b = add(p0, zOff);
      const p1b = add(p1, zOff);
      const p2b = add(p2, zOff);
      const p3b = add(p3, zOff);
      stainless.flatQuad(p0, p1, p2, p3, [0, 0, 1]);
      stainless.flatQuad(p0b, p3b, p2b, p1b, [0, 0, -1]);
    }
  }
}

/**
 * 甲板五金与港口系泊细节：
 * - 低矮流线船艏不锈钢护栏（Bow Rail）
 * - 6 个船用不锈钢羊角系缆栓（Marine Cleats）
 * - 4 个斜嵌式舷缘竿插（Flush-Mount Rod Holders）
 * - 右艉折叠不锈钢下水泳梯（Swim Ladder）
 * - 靠码头侧 2 个深蓝充气防撞护舷球（Fenders）+ 尼龙吊绳 + 船艏盘绳
 */
function appendDeckHardwareAndMooring(
  stainless: BoatBatch,
  dark: BoatBatch,
  fender: BoatBatch,
  rope: BoatBatch,
  berthSide: -1 | 1,
): void {
  // 1) 船艏低矮流线不锈钢护栏（沿船艏舷缘左右升起并在尖端交汇）
  const railZ = [0.65, 1.15, 1.65, 2.15, 2.55, 2.86];
  const railH = [0.06, 0.13, 0.17, 0.19, 0.20, 0.21];
  const railPts: Vec3[] = [];
  for (let i = 0; i < railZ.length; i++) {
    const p = hullParams(tFromZ(railZ[i]!));
    const rx = p.beam - p.gunwaleW * 0.45;
    railPts.push([-rx, p.sheerY + railH[i]!, p.z]);
  }
  const pBow = hullParams(tFromZ(2.94));
  railPts.push([0, pBow.sheerY + 0.22, pBow.z]);
  for (let i = railZ.length - 1; i >= 0; i--) {
    const p = hullParams(tFromZ(railZ[i]!));
    const rx = p.beam - p.gunwaleW * 0.45;
    railPts.push([rx, p.sheerY + railH[i]!, p.z]);
  }
  stainless.tubePath(railPts, 0.013, 8);
  // 护栏立柱底座
  for (const side of [-1, 1] as const) {
    for (let i = 0; i < railZ.length; i++) {
      const p = hullParams(tFromZ(railZ[i]!));
      const rx = side * (p.beam - p.gunwaleW * 0.45);
      stainless.tube([rx, p.sheerY, p.z], [rx, p.sheerY + railH[i]!, p.z], 0.011, 0.011, 6);
    }
  }

  // 2) 6 个船用羊角系缆栓（船尾、船中、船艏左右各一对）
  for (const cz of [-2.68, 0.15, 2.38] as const) {
    const p = hullParams(tFromZ(cz));
    for (const side of [-1, 1] as const) {
      const cx = side * (p.beam - p.gunwaleW * 0.48);
      const cy = p.sheerY + 0.01;
      // 底座两支脚 + 顶部双耳羊角横杆
      stainless.tube([cx, cy, cz - 0.032], [cx, cy + 0.036, cz - 0.022], 0.008, 0.007, 6);
      stainless.tube([cx, cy, cz + 0.032], [cx, cy + 0.036, cz + 0.022], 0.008, 0.007, 6);
      stainless.tube([cx, cy + 0.038, cz - 0.085], [cx, cy + 0.038, cz + 0.085], 0.010, 0.010, 8);
    }
  }

  // 3) 4 个斜嵌式舷缘不锈钢竿插（船中后部左右各 2 个）
  for (const rz of [-1.85, -1.05] as const) {
    const p = hullParams(tFromZ(rz));
    for (const side of [-1, 1] as const) {
      const rx = side * (p.beam - p.gunwaleW * 0.5);
      stainless.tube([rx, p.sheerY - 0.06, rz + 0.04], [rx, p.sheerY + 0.022, rz - 0.01], 0.026, 0.030, 10);
      dark.tube([rx, p.sheerY - 0.02, rz + 0.015], [rx, p.sheerY + 0.026, rz - 0.012], 0.020, 0.020, 8);
    }
  }

  // 4) 船艏滚轮锚架（Bow Roller）
  const anchor = GameConfig.harborLife.boat_voyage;
  const pStem = hullParams(anchor.anchor_roller_station);
  stainless.box([0, pStem.sheerY + anchor.anchor_roller_bracket_height_m, pStem.z + anchor.anchor_roller_bracket_offset_m],
    anchor.anchor_roller_bracket_size_m as [number, number, number]);
  const [, y, z] = bowAnchorRoller();
  const half = anchor.anchor_roller_width_m / 2;
  dark.tube([-half, y, z], [half, y, z], anchor.anchor_roller_radius_m);

  // 5) 右艉外侧折叠不锈钢泳梯（Swim Ladder）
  const swimSide = -berthSide;
  const pTr = hullParams(0);
  const lx = swimSide * 0.72;
  const lz = pTr.z - 0.04;
  for (const dx of [-0.11, 0.11] as const) {
    stainless.tube([lx + dx, 0.72, lz], [lx + dx, 0.24, lz - 0.06], 0.012, 0.012, 8);
  }
  for (const sy of [0.34, 0.52] as const) {
    stainless.tube([lx - 0.11, sy, lz - 0.04], [lx + 0.11, sy, lz - 0.04], 0.012, 0.012, 8);
  }

  // 6) 靠码头侧悬挂 2 个深蓝充气护舷气球（Boat Fenders）+ 尼龙吊绳
  for (const fz of [-1.45, 0.75] as const) {
    const p = hullParams(tFromZ(fz));
    const fx = berthSide * (p.beam + 0.105);
    const fTopY = p.sheerY - 0.14;
    const fBotY = p.sheerY - 0.54;
    // 圆柱机身 + 上下圆头
    fender.tube([fx, fBotY, fz], [fx, fTopY, fz], 0.085, 0.085, 14, false, false);
    fender.ellipsoid([fx, fTopY, fz], [0.085, 0.055, 0.085], 14, 8);
    fender.ellipsoid([fx, fBotY, fz], [0.085, 0.055, 0.085], 14, 8);
    // 吊绳挂回舷缘
    rope.tube([fx, fTopY + 0.04, fz], [berthSide * (p.beam - 0.04), p.sheerY + 0.02, fz], 0.008, 0.008, 6);
  }

  // 7) 船艏甲板上整齐盘好的系泊缆绳卷
  for (let ring = 0; ring < 3; ring++) {
    const r = 0.08 + ring * 0.026;
    const coil: Vec3[] = [];
    for (let i = 0; i <= 18; i++) {
      const a = (i / 18) * Math.PI * 2;
      coil.push([berthSide * 0.22 + Math.cos(a) * r, BOW_DECK_Y_M + 0.022, 2.38 + Math.sin(a) * r]);
    }
    rope.tubePath(coil, 0.011, 6, true);
  }
}

/** Local attachment point shared by the roller, cable and animated anchor. */
export function bowAnchorRoller(): [number, number, number] {
  const cfg = GameConfig.harborLife.boat_voyage;
  const bow = hullParams(cfg.anchor_roller_station);
  return [0, bow.sheerY + cfg.anchor_roller_height_m, bow.z + cfg.anchor_roller_length_m];
}

/** Unit-length anchor with its eye at the origin. The scene supplies the overall scale. */
export function buildBoatAnchorMesh(): MeshAsset {
  const anchor = new BoatBatch();
  const eye: Vec3[] = [];
  for (let i = 0; i <= 20; i++) {
    const a = i * Math.PI / 10;
    eye.push([Math.sin(a) * 0.09, -0.09 + Math.cos(a) * 0.09, 0]);
  }
  anchor.tubePath(eye, 0.026, 8, true);
  anchor.tube([0, -0.17, 0], [0, -0.93, 0], 0.046, 0.065);
  anchor.tube([-0.33, -0.24, 0], [0.33, -0.24, 0], 0.029);
  for (const side of [-1, 1]) {
    const shoulder: Vec3 = [side * 0.3, -0.82, 0];
    anchor.tube([0, -0.93, 0], shoulder, 0.064, 0.05);
    anchor.tube(shoulder, [side * 0.44, -0.62, 0], 0.05, 0.037);
    const tip: Vec3 = [side * 0.47, -0.44, 0];
    const left: Vec3 = [side * 0.26, -0.71, 0.11];
    const right: Vec3 = [side * 0.26, -0.71, -0.11];
    const back: Vec3 = [side * 0.48, -0.77, 0];
    anchor.flatTri(tip, left, right, [-side, 1, 0]);
    anchor.flatTri(tip, right, back, [side, 0, -1]);
    anchor.flatTri(tip, back, left, [side, 0, 1]);
    anchor.flatTri(left, back, right, [0, -1, 0]);
  }
  return anchor.build();
}

/**
 * 兼容用纯船壳网格（用于 `verify-boat-hull.mts` 等单网格拓扑/尺寸检验）。
 */
export function buildSkiffHull(): MeshAsset {
  const hull = new BoatBatch();
  const ts = stationTs(40);
  appendHullStructure(hull, hull, hull, ts, false);
  return hull.build();
}

export const DOCKED_BOAT_PARTS = [
  'hull',
  'navy',
  'amber',
  'bottom',
  'deck',
  'rub_rail',
  'cushion',
  'console_dark',
  'screen',
  'stainless',
  'windshield',
  'motor_cowl',
  'motor_accent',
  'nav_red',
  'nav_green',
  'nav_white',
  'fender',
  'rope',
  'rod',
] as const;

export type DockedBoatPartKey = (typeof DOCKED_BOAT_PARTS)[number];

/**
 * 完整程序化海钓中控艇多材质网格集合（按材质分组，含封闭船壳和自排水高甲板）。
 * `berthSide`: 码头所在船体局部侧（`yaw_deg = 180` 时右舷 `+1` 朝向码头）。
 */
export function buildDockedBoatMeshes(berthSide: -1 | 1 = 1): Record<`mesh/boat/${DockedBoatPartKey}`, MeshAsset> {
  const batches: Record<DockedBoatPartKey, BoatBatch> = {
    hull: new BoatBatch(),
    navy: new BoatBatch(),
    amber: new BoatBatch(),
    bottom: new BoatBatch(),
    deck: new BoatBatch(),
    rub_rail: new BoatBatch(),
    cushion: new BoatBatch(),
    console_dark: new BoatBatch(),
    screen: new BoatBatch(),
    stainless: new BoatBatch(),
    windshield: new BoatBatch(),
    motor_cowl: new BoatBatch(),
    motor_accent: new BoatBatch(),
    nav_red: new BoatBatch(),
    nav_green: new BoatBatch(),
    nav_white: new BoatBatch(),
    fender: new BoatBatch(),
    rope: new BoatBatch(),
    rod: new BoatBatch(),
  };

  const ts = stationTs(40);
  appendHullStructure(batches.hull, batches.navy, batches.bottom, ts, true);
  appendDecksAndBoxes(batches.hull, batches.deck, batches.cushion, batches.console_dark);
  appendRubRail(batches.rub_rail, batches.stainless, ts);
  appendCenterConsole(
    batches.hull,
    batches.cushion,
    batches.console_dark,
    batches.screen,
    batches.amber,
    batches.stainless,
    batches.windshield,
  );
  appendTTopAndElectronics(batches);
  appendLeaningPost(batches.hull, batches.cushion, batches.console_dark, batches.stainless, batches.navy);
  appendTwinOutboards(batches);
  addHullStripes(batches, (z, drop) => {
    const t = tFromZ(z);
    const y = hullParams(t).sheerY - drop;
    return [outerXAtY(t, y), y, z];
  });
  addLifeRing(batches, berthSide);
  appendDeckHardwareAndMooring(batches.stainless, batches.console_dark, batches.fender, batches.rope, berthSide);

  const out = {} as Record<`mesh/boat/${DockedBoatPartKey}`, MeshAsset>;
  for (const key of DOCKED_BOAT_PARTS) {
    out[`mesh/boat/${key}`] = batches[key].build();
  }
  return out;
}

/** 船体关键尺寸（局部坐标系，供场景摆放与测试校验）。 */
export const SKIFF = {
  lengthM: LENGTH_M,
  halfBeamM: HALF_BEAM_M,
  /** 舷缘最高处（船艏）。 */
  sheerMaxM: 1.06,
  /** 船尾舷缘高度。 */
  sheerAftM: 0.86,
  /** 自排水主舱甲板高度（严格高于静止水线）。 */
  floorYM: FLOOR_Y_M,
  /** 静止设计水线高度。 */
  waterlineYM: WATERLINE_Y_M,
  /** 前抛投甲板高度。 */
  bowDeckYM: BOW_DECK_Y_M,
  /** 艉部挂机槽底高度。 */
  splashwellYM: SPLASHWELL_Y_M,
} as const;

/** A shallow water layer constrained to the main lower cockpit. */
export function buildCockpitWaterMesh(): MeshAsset {
  const [across, along] = GameConfig.harborLife.boat_overtopping.pool_grid_samples as [number, number];
  const grid: Vec3[][] = [];
  for (let j = 0; j <= along; j++) {
    const z = lerp(BOAT_COCKPIT.zMin, BOAT_COCKPIT.zMax, j / along);
    const halfWidth = cockpitHalfWidthAt(z);
    const row: Vec3[] = [];
    for (let i = 0; i <= across; i++) row.push([lerp(-halfWidth, halfWidth, i / across), BOAT_COCKPIT.floorYM, z]);
    grid.push(row);
  }
  const b = new BoatBatch();
  b.smoothGrid(grid, () => [0, 1, 0]);
  const mesh = b.build();
  if (mesh.aabb) mesh.aabb[4] = SKIFF.sheerMaxM;
  return mesh;
}

export function buildBoatSplashDropletMesh(): MeshAsset {
  const b = new BoatBatch();
  b.ellipsoid([0, 0, 0], [1, 1, 1], 8, 6);
  return b.build();
}
