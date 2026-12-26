import { meshFromInterleaved } from '@forgeax/engine/geometry';
import type { MeshAsset } from '@forgeax/engine/types';
import { fishEyeCoords, fishSideUV } from '../materials/realistic-fish-skin.ts';
import type { FishMeshFamily } from '../shared/game-config.ts';

export const FISH_Z_TAIL = -0.36;
export const FISH_Z_HEAD = 0.46;
export const FISH_BODY_LEN = FISH_Z_HEAD - FISH_Z_TAIL;
const BILLFISH_LOWER_JAW_TIP: [number, number, number] = [0, -0.008, FISH_Z_HEAD + 0.14];

const clamp01 = (n: number) => Math.max(0, Math.min(1, n));
const smoothstep = (t: number) => {
  const x = clamp01(t);
  return x * x * (3 - 2 * x);
};
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

export type BodySection = {
  /** 半宽（X 方向最大半径） */
  readonly rx: number;
  /** 背脊 Y 坐标（+Y） */
  readonly topY: number;
  /** 腹缘 Y 坐标（-Y） */
  readonly botY: number;
  /** 腹部收窄系数（0=圆润纺锤，1=侧扁刀刃腹） */
  readonly keel: number;
};

/**
 * 统一的鱼体纵向解剖剖面（供 3D 放样网格与 2D 写实贴图共用，保证轮廓/眼睛/鳃盖/侧线 100% 对齐）。
 * t = 0 尾柄末端（FISH_Z_TAIL），t = 1 吻端（FISH_Z_HEAD）。
 */
export function fishBodyProfile(t: number, family: FishMeshFamily): BodySection {
  const tc = clamp01(t);
  // 真实鱼类的尾柄收窄（t ∈ [0, 0.20]）：平滑过渡到细长有力的尾柄
  const peduncle = tc < 0.22 ? 0.20 + 0.80 * smoothstep(tc / 0.22) : 1.0;
  // 吻端自然收口（t > 0.92）
  const nosePinch = tc > 0.90 ? Math.pow(Math.max(0.02, (1 - tc) / 0.10), 0.55) : 1.0;
  const minR = 0.004;

  switch (family) {
    case 'pomfret': {
      // 银鲳：极度侧扁的菱形/卵圆形高体，吻端圆钝
      const s = Math.sin(Math.pow(tc, 0.92) * Math.PI);
      const arch = Math.pow(s, 0.68) * peduncle * nosePinch;
      const headRound = tc > 0.78 ? Math.pow(Math.max(0.03, (1 - tc) / 0.22), 0.48) : 1;
      return {
        rx: Math.max(minR, 0.044 * s * headRound * (0.35 + 0.65 * peduncle)),
        topY: Math.max(minR, 0.39 * arch),
        botY: -Math.max(minR, 0.38 * arch),
        keel: 0.72,
      };
    }
    case 'bream': {
      // 真鲷/黑鲷：高背侧扁椭圆形，额头高耸微隆，向吻端斜下
      const dorsal = tc < 0.72
        ? Math.sin((tc / 0.72) * Math.PI * 0.5)
        : Math.cos(((tc - 0.72) / 0.28) * Math.PI * 0.5);
      const belly = Math.sin(Math.pow(tc, 0.82) * Math.PI);
      const brow = tc > 0.64 && tc < 0.94 ? Math.sin(((tc - 0.64) / 0.30) * Math.PI) * 0.035 : 0;
      return {
        rx: Math.max(minR, 0.095 * Math.pow(belly, 0.85) * peduncle * nosePinch),
        topY: Math.max(minR, (0.28 * Math.pow(dorsal, 0.82) + brow) * peduncle * nosePinch),
        botY: -Math.max(minR, 0.21 * Math.pow(belly, 0.88) * peduncle * nosePinch),
        keel: 0.55,
      };
    }
    case 'mahi': {
      // 鲯鳅（鬼头刀）：标志性高耸陡直方额头，向尾部修长收细
      const base = Math.sin(Math.pow(tc, 0.72) * Math.PI);
      const forehead = tc > 0.58 ? Math.sin(clamp01((tc - 0.58) / 0.42) * Math.PI) * 0.125 : 0;
      const topH = (0.145 * Math.pow(base, 0.85) + forehead) * peduncle * nosePinch;
      const botH = 0.125 * Math.pow(base, 0.88) * peduncle * nosePinch;
      return {
        rx: Math.max(minR, 0.078 * Math.pow(base, 0.82) * peduncle * nosePinch),
        topY: Math.max(minR, topH),
        botY: -Math.max(minR, botH),
        keel: 0.60,
      };
    }
    case 'mackerel': {
      // 马鲛/鲭鱼：修长流线纺锤体，尖吻，极细尾柄
      const s = Math.sin(Math.pow(tc, 0.76) * Math.PI);
      const sharpNose = tc > 0.78 ? Math.pow(Math.max(0.02, (1 - tc) / 0.22), 0.72) : 1;
      const slimPed = tc < 0.24 ? 0.16 + 0.84 * smoothstep(tc / 0.24) : 1;
      return {
        rx: Math.max(minR, 0.056 * Math.pow(s, 0.85) * slimPed * sharpNose),
        topY: Math.max(minR, 0.088 * Math.pow(s, 0.88) * slimPed * sharpNose),
        botY: -Math.max(minR, 0.080 * Math.pow(s, 0.90) * slimPed * sharpNose),
        keel: 0.22,
      };
    }
    case 'perch': {
      // 海鲈/石斑：厚实掠食体态，背部前段拱起，头部宽厚下颌微突
      const dorsal = tc < 0.62
        ? Math.sin((tc / 0.62) * Math.PI * 0.5)
        : 0.45 + 0.55 * Math.cos(((tc - 0.62) / 0.38) * Math.PI * 0.5);
      const belly = Math.sin(Math.pow(tc, 0.78) * Math.PI);
      return {
        rx: Math.max(minR, 0.092 * Math.pow(belly, 0.82) * peduncle * nosePinch),
        topY: Math.max(minR, 0.165 * dorsal * peduncle * nosePinch),
        botY: -Math.max(minR, 0.135 * Math.pow(belly, 0.85) * peduncle * nosePinch),
        keel: 0.30,
      };
    }
    case 'cod': {
      // 鳕鱼：前躯圆胖厚重，后躯修长渐细，吻部圆钝微上覆
      const front = tc < 0.68
        ? Math.sin((tc / 0.68) * Math.PI * 0.5)
        : Math.cos(((tc - 0.68) / 0.32) * Math.PI * 0.5);
      const taper = 0.45 + 0.55 * smoothstep(tc / 0.55);
      return {
        rx: Math.max(minR, 0.115 * front * taper * peduncle * nosePinch),
        topY: Math.max(minR, 0.150 * front * taper * peduncle * nosePinch),
        botY: -Math.max(minR, 0.138 * front * taper * peduncle * nosePinch),
        keel: 0.16,
      };
    }
    case 'tuna': {
      // 金枪鱼：强健水滴/鱼雷型远洋躯干，中前部极饱满，尾柄极细
      const s = Math.sin(Math.pow(tc, 0.86) * Math.PI);
      const slimPed = tc < 0.24 ? 0.15 + 0.85 * smoothstep(tc / 0.24) : 1;
      const sharpNose = tc > 0.82 ? Math.pow(Math.max(0.02, (1 - tc) / 0.18), 0.68) : 1;
      return {
        rx: Math.max(minR, 0.135 * Math.pow(s, 0.78) * slimPed * sharpNose),
        topY: Math.max(minR, 0.172 * Math.pow(s, 0.86) * slimPed * sharpNose),
        botY: -Math.max(minR, 0.158 * Math.pow(s, 0.88) * slimPed * sharpNose),
        keel: 0.14,
      };
    }
    case 'billfish': {
      // 旗鱼：修长侧扁的远洋流线躯干（长枪吻另行放样）
      const s = Math.sin(Math.pow(tc, 0.70) * Math.PI);
      const slimPed = tc < 0.24 ? 0.16 + 0.84 * smoothstep(tc / 0.24) : 1;
      return {
        rx: Math.max(minR, 0.052 * Math.pow(s, 0.85) * slimPed * nosePinch),
        topY: Math.max(minR, 0.105 * Math.pow(s, 0.82) * slimPed * nosePinch),
        botY: -Math.max(minR, 0.088 * Math.pow(s, 0.86) * slimPed * nosePinch),
        keel: 0.48,
      };
    }
    default: {
      // silvery（黄花鱼/近海银鱼）：经典流畅海鱼比例
      const s = Math.sin(Math.pow(tc, 0.78) * Math.PI);
      return {
        rx: Math.max(minR, 0.076 * Math.pow(s, 0.86) * peduncle * nosePinch),
        topY: Math.max(minR, 0.158 * Math.pow(s, 0.84) * peduncle * nosePinch),
        botY: -Math.max(minR, 0.138 * Math.pow(s, 0.88) * peduncle * nosePinch),
        keel: 0.36,
      };
    }
  }
}

/** The visible mouth seam used by the fish's generated skin and the hook anchor. */
export function fishMouthLineY(z: number, topY: number, botY: number): number {
  return botY + (topY - botY) * (0.34 + (z - 0.355) * 0.58);
}

/** Local-space lip anchor, following the same head geometry as the rendered fish. */
export function fishMouthAnchor(family: FishMeshFamily): [number, number, number] {
  if (family === 'billfish') return [...BILLFISH_LOWER_JAW_TIP];
  const head = fishBodyProfile(1, family);
  return [0, fishMouthLineY(FISH_Z_HEAD, head.topY, head.botY), FISH_Z_HEAD];
}

type MeshBuilder = {
  verts: number[];
  idx: number[];
  pushVert: (x: number, y: number, z: number, nx: number, ny: number, nz: number, u: number, v: number) => number;
  pushTri: (a: number, b: number, c: number) => void;
};

function createBuilder(): MeshBuilder {
  const verts: number[] = [];
  const idx: number[] = [];
  return {
    verts,
    idx,
    pushVert(x, y, z, nx, ny, nz, u, v) {
      const len = Math.hypot(nx, ny, nz) || 1;
      const id = verts.length / 8;
      verts.push(x, y, z, nx / len, ny / len, nz / len, u, v);
      return id;
    },
    pushTri(a, b, c) {
      const ao = a * 8, bo = b * 8, co = c * 8;
      const e1x = verts[bo]! - verts[ao]!, e1y = verts[bo + 1]! - verts[ao + 1]!, e1z = verts[bo + 2]! - verts[ao + 2]!;
      const e2x = verts[co]! - verts[ao]!, e2y = verts[co + 1]! - verts[ao + 1]!, e2z = verts[co + 2]! - verts[ao + 2]!;
      const fx = e1y * e2z - e1z * e2y;
      const fy = e1z * e2x - e1x * e2z;
      const fz = e1x * e2y - e1y * e2x;
      const nx = verts[ao + 3]! + verts[bo + 3]! + verts[co + 3]!;
      const ny = verts[ao + 4]! + verts[bo + 4]! + verts[co + 4]!;
      const nz = verts[ao + 5]! + verts[bo + 5]! + verts[co + 5]!;
      if (fx * nx + fy * ny + fz * nz < 0) idx.push(a, c, b);
      else idx.push(a, b, c);
    },
  };
}

type Vec3 = [number, number, number];

/**
 * 构建双面、带根部到梢部厚度渐变与鳍条微起伏的曲面鱼鳍网格。
 * gridPoint(u, v) 返回鳍中面上的 3D 坐标：u∈[0,1] 沿鳍基方向，v∈[0,1] 从鳍根到鳍梢。
 */
function addSculptedFin(
  b: MeshBuilder,
  uSegs: number,
  vSegs: number,
  gridPoint: (u: number, v: number) => Vec3,
  opts: {
    baseThickness?: number;
    tipThickness?: number;
    rayCount?: number;
    rayAmp?: number;
  } = {},
) {
  const baseThick = opts.baseThickness ?? 0.006;
  const tipThick = opts.tipThickness ?? 0.0012;
  const rayCount = opts.rayCount ?? 12;
  const rayAmp = opts.rayAmp ?? 0.0018;

  const cols = uSegs + 1;
  const rows = vSegs + 1;
  const pts: Vec3[] = new Array(rows * cols);
  const norms: Vec3[] = new Array(rows * cols);

  for (let iv = 0; iv <= vSegs; iv++) {
    const v = iv / vSegs;
    for (let iu = 0; iu <= uSegs; iu++) {
      const u = iu / uSegs;
      pts[iv * cols + iu] = gridPoint(u, v);
    }
  }

  for (let iv = 0; iv <= vSegs; iv++) {
    for (let iu = 0; iu <= uSegs; iu++) {
      // 在角点处若鳍高收敛为 0（如 u=0 或 u=1 处 shape(u)=0），微移采样点以避免退化零叉积，确保法线符号与鳍面一致
      const uSample = clamp01(iu / uSegs);
      const vSample = clamp01(iv / vSegs);
      const u0 = Math.max(0, uSample - 0.02);
      const u1 = Math.min(1, uSample + 0.02);
      const v0 = Math.max(0.02, vSample - 0.02);
      const v1 = Math.min(1, Math.max(0.06, vSample + 0.02));
      const pL = gridPoint(u0, Math.max(0.04, vSample));
      const pR = gridPoint(u1, Math.max(0.04, vSample));
      const pD = gridPoint(clamp01(0.04 + uSample * 0.92), v0);
      const pU = gridPoint(clamp01(0.04 + uSample * 0.92), v1);
      const tx = pR[0] - pL[0], ty = pR[1] - pL[1], tz = pR[2] - pL[2];
      const bx = pU[0] - pD[0], by = pU[1] - pD[1], bz = pU[2] - pD[2];
      let nx = ty * bz - tz * by;
      let ny = tz * bx - tx * bz;
      let nz = tx * by - ty * bx;
      const len = Math.hypot(nx, ny, nz);
      if (len < 1e-7) {
        nx = 1; ny = 0; nz = 0;
      } else {
        nx /= len; ny /= len; nz /= len;
      }
      norms[iv * cols + iu] = [nx, ny, nz];
    }
  }

  const frontIds: number[] = new Array(rows * cols);
  const backIds: number[] = new Array(rows * cols);
  for (let iv = 0; iv <= vSegs; iv++) {
    const v = iv / vSegs;
    const thick = lerp(baseThick, tipThick, Math.pow(v, 0.7));
    for (let iu = 0; iu <= uSegs; iu++) {
      const u = iu / uSegs;
      const k = iv * cols + iu;
      const p = pts[k]!;
      const n = norms[k]!;
      // 根据局部网格步长限制法向偏移上限，彻底消除根部曲率半径小于厚度时的自交翻转面片
      const pAdjU = pts[iv * cols + (iu < uSegs ? iu + 1 : iu - 1)]!;
      const pAdjV = pts[(iv < vSegs ? iv + 1 : iv - 1) * cols + iu]!;
      const duLen = Math.hypot(pAdjU[0] - p[0], pAdjU[1] - p[1], pAdjU[2] - p[2]);
      const dvLen = Math.hypot(pAdjV[0] - p[0], pAdjV[1] - p[1], pAdjV[2] - p[2]);
      const maxSafeOff = Math.max(0.0004, Math.min(duLen, dvLen) * 0.35);
      const rayRipple = Math.sin(u * rayCount * Math.PI * 2) * rayAmp * Math.sin(v * Math.PI);
      const off = Math.min(maxSafeOff, Math.max(0.0002, thick + rayRipple));
      const [su, sv] = fishSideUV(p[2], p[1]);
      frontIds[k] = b.pushVert(p[0] + n[0] * off, p[1] + n[1] * off, p[2] + n[2] * off, n[0], n[1], n[2], su, sv);
      backIds[k] = b.pushVert(p[0] - n[0] * off, p[1] - n[1] * off, p[2] - n[2] * off, -n[0], -n[1], -n[2], su, sv);
    }
  }

  for (let iv = 0; iv < vSegs; iv++) {
    for (let iu = 0; iu < uSegs; iu++) {
      const a = iv * cols + iu;
      const b0 = a + 1;
      const c = a + cols;
      const d = c + 1;
      b.pushTri(frontIds[a]!, frontIds[b0]!, frontIds[c]!);
      b.pushTri(frontIds[b0]!, frontIds[d]!, frontIds[c]!);
      b.pushTri(backIds[a]!, backIds[c]!, backIds[b0]!);
      b.pushTri(backIds[b0]!, backIds[c]!, backIds[d]!);
    }
  }
}

/** 计算躯干放样网格上单个顶点的解剖坐标（含侧扁龙骨、鳃盖立体起伏、尾柄侧隆起、嘴裂微凹） */
function sampleBodyPoint(t: number, a: number, family: FishMeshFamily): Vec3 {
  const sec = fishBodyProfile(t, family);
  const z = FISH_Z_TAIL + t * FISH_BODY_LEN;
  const ca = Math.cos(a);
  const sa = Math.sin(a);

  // 非对称背腹高度
  let y = sa >= 0 ? sa * sec.topY : sa * (-sec.botY);

  // 横截面塑形：背部肌肉略饱满，腹部依 keel 系数收窄为流线龙骨
  let widthFactor = 1.0;
  if (sa < 0) {
    widthFactor *= 1.0 - sec.keel * 0.42 * (-sa);
  } else {
    widthFactor *= 1.0 + 0.08 * Math.sin(sa * Math.PI);
  }

  // 鳃盖（Operculum）微凸与鳃缝微凹，增强头部与躯干的 3D 解剖分段
  const flankMask = Math.abs(ca);
  if (t > 0.66 && t < 0.80 && Math.abs(sa) < 0.78) {
    const gillBell = Math.sin(((t - 0.66) / 0.14) * Math.PI);
    const gillGroove = Math.exp(-Math.pow((t - 0.69) / 0.018, 2));
    widthFactor += (gillBell * 0.085 - gillGroove * 0.075) * flankMask;
  }

  // 金枪鱼/马鲛/旗鱼的尾柄水平侧隆起（Caudal Keel）
  if ((family === 'tuna' || family === 'mackerel' || family === 'billfish') && t > 0.01 && t < 0.16) {
    const keelZ = Math.sin(((t - 0.01) / 0.15) * Math.PI);
    const keelY = Math.exp(-Math.pow(sa / 0.22, 2));
    widthFactor += keelZ * keelY * 0.42;
  }

  let x = ca * sec.rx * widthFactor;

  // 吻端嘴裂微凹，让上下颌在 3D 光照下可读
  if (t > 0.88 && sa > -0.45 && sa < 0.05) {
    const mouthLine = Math.exp(-Math.pow((sa + 0.18) / 0.12, 2));
    const mouthT = smoothstep((t - 0.88) / 0.10);
    x *= 1 - 0.18 * mouthLine * mouthT;
    y += (sec.topY - sec.botY) * 0.04 * mouthLine * mouthT;
  }

  return [x, y, z];
}

/** 放样圆锥/枪吻（用于旗鱼长枪吻与下颌、鳕鱼颌须，使用右手正交基保证任意朝向外法线与三角绕序一致） */
function addTaperedCone(
  b: MeshBuilder,
  baseCenter: Vec3,
  tipPos: Vec3,
  rxBase: number,
  ryBase: number,
  segs = 10,
  rings = 6,
) {
  let wx = tipPos[0] - baseCenter[0];
  let wy = tipPos[1] - baseCenter[1];
  let wz = tipPos[2] - baseCenter[2];
  const wLen = Math.hypot(wx, wy, wz) || 1;
  wx /= wLen; wy /= wLen; wz /= wLen;

  // 选取不共线参考轴构造右手正交基 (U, V, W)，满足 U × V = W，V × W = U
  const ref: Vec3 = Math.abs(wy) < 0.9 ? [0, 1, 0] : [0, 0, 1];
  let ux = ref[1] * wz - ref[2] * wy;
  let uy = ref[2] * wx - ref[0] * wz;
  let uz = ref[0] * wy - ref[1] * wx;
  const uLen = Math.hypot(ux, uy, uz) || 1;
  ux /= uLen; uy /= uLen; uz /= uLen;
  const vx = wy * uz - wz * uy;
  const vy = wz * ux - wx * uz;
  const vz = wx * uy - wy * ux;

  const ringIds: number[] = [];
  for (let ir = 0; ir <= rings; ir++) {
    const u = ir / rings;
    const scale = Math.max(0.04, Math.pow(1 - u, 0.85));
    const cx = lerp(baseCenter[0], tipPos[0], u);
    const cy = lerp(baseCenter[1], tipPos[1], u);
    const cz = lerp(baseCenter[2], tipPos[2], u);
    ringIds.push(b.verts.length / 8);
    for (let is = 0; is <= segs; is++) {
      const a = (is / segs) * Math.PI * 2;
      const ca = Math.cos(a), sa = Math.sin(a);
      const ox = (ca * ux * rxBase + sa * vx * ryBase) * scale;
      const oy = (ca * uy * rxBase + sa * vy * ryBase) * scale;
      const oz = (ca * uz * rxBase + sa * vz * ryBase) * scale;
      const px = cx + ox, py = cy + oy, pz = cz + oz;
      const nx = ca * ux / rxBase + sa * vx / ryBase + wx * 0.15;
      const ny = ca * uy / rxBase + sa * vy / ryBase + wy * 0.15;
      const nz = ca * uz / rxBase + sa * vz / ryBase + wz * 0.15;
      const [su, sv] = fishSideUV(pz, py);
      b.pushVert(px, py, pz, nx, ny, nz, su, sv);
    }
  }
  for (let ir = 0; ir < rings; ir++) {
    const r0 = ringIds[ir]!;
    const r1 = ringIds[ir + 1]!;
    for (let is = 0; is < segs; is++) {
      // (B - A) 沿 +V，(C - A) 沿 +W => (+V) × (+W) = +U（严格朝外 CCW）
      b.pushTri(r0 + is, r0 + is + 1, r1 + is);
      b.pushTri(r0 + is + 1, r1 + is + 1, r1 + is);
    }
  }
}

/** 高精度 3D 眼球（使用与贴图完全一致的眼位与逐顶点侧面 UV，确保虹膜/瞳孔/高光精准贴合） */
function addEye(b: MeshBuilder, side: -1 | 1, family: FishMeshFamily) {
  const eye = fishEyeCoords(family);
  const t = clamp01((eye.z - FISH_Z_TAIL) / FISH_BODY_LEN);
  const sec = fishBodyProfile(t, family);
  const eyeY = sec.botY + (sec.topY - sec.botY) * eye.yFrac;
  // 贴合头部曲面并略微外凸，形成真实晶状体球面
  const sa = clamp01((eyeY - sec.botY) / Math.max(0.001, sec.topY - sec.botY)) * 2 - 1;
  const surfaceX = Math.sqrt(Math.max(0.15, 1 - sa * sa * 0.72)) * sec.rx;
  const cx = side * (surfaceX * 0.84);
  const rx = eye.r * 0.62;
  const ry = eye.r * 1.02;
  const rz = eye.r * 1.05;

  const lat = 8;
  const lon = 14;
  const ids: number[] = [];
  for (let i = 0; i <= lat; i++) {
    const v = (i / lat) * Math.PI;
    for (let j = 0; j <= lon; j++) {
      const u = (j / lon) * Math.PI * 2;
      const nx = Math.sin(v) * Math.cos(u);
      const ny = Math.cos(v);
      const nz = Math.sin(v) * Math.sin(u);
      const px = cx + nx * rx;
      const py = eyeY + ny * ry;
      const pz = eye.z + nz * rz;
      const [su, sv] = fishSideUV(pz, py);
      ids.push(b.pushVert(px, py, pz, nx / rx, ny / ry, nz / rz, su, sv));
    }
  }
  const stride = lon + 1;
  for (let i = 0; i < lat; i++) {
    for (let j = 0; j < lon; j++) {
      const a = ids[i * stride + j]!;
      const c = ids[i * stride + j + 1]!;
      const d = ids[(i + 1) * stride + j]!;
      const e = ids[(i + 1) * stride + j + 1]!;
      // (c - a) 沿 +Z，(d - a) 沿 -Y => (+Z) × (-Y) = +X（严格朝外 CCW）
      b.pushTri(a, c, d);
      b.pushTri(c, e, d);
    }
  }
}

/** 尾鳍参数（不同鱼种具有新月尾、深叉尾、浅叉尾或截形圆尾） */
function addCaudalFin(b: MeshBuilder, family: FishMeshFamily) {
  const cfg: Record<FishMeshFamily, { len: number; span: number; fork: number; lunate: number }> = {
    silvery:  { len: 0.23, span: 0.19, fork: 0.56, lunate: 0.20 },
    pomfret:  { len: 0.24, span: 0.24, fork: 0.68, lunate: 0.32 },
    perch:    { len: 0.18, span: 0.15, fork: 0.18, lunate: 0.05 },
    bream:    { len: 0.20, span: 0.17, fork: 0.38, lunate: 0.15 },
    mackerel: { len: 0.22, span: 0.17, fork: 0.66, lunate: 0.42 },
    cod:      { len: 0.15, span: 0.12, fork: 0.04, lunate: 0.00 },
    mahi:     { len: 0.25, span: 0.23, fork: 0.72, lunate: 0.36 },
    billfish: { len: 0.28, span: 0.29, fork: 0.78, lunate: 0.55 },
    tuna:     { len: 0.27, span: 0.29, fork: 0.80, lunate: 0.62 },
  };
  const c = cfg[family];
  const ped = fishBodyProfile(0.03, family);
  const rootH = Math.max(0.018, (ped.topY - ped.botY) * 0.48);
  const zRoot = FISH_Z_TAIL + 0.025;

  // u ∈ [0, 1] 从下叶尖端到上叶尖端（0.5 为叉口中心），v ∈ [0, 1] 从尾柄根部到尾鳍后缘
  addSculptedFin(b, 16, 6, (u, v) => {
    const s = u * 2 - 1; // -1 (下叶) .. +1 (上叶)
    const absS = Math.abs(s);
    // 尾鳍上下展宽随 v 弧形张开
    const spread = Math.pow(v, 0.78);
    const yRoot = s * rootH;
    const yEdge = s * c.span;
    // 新月弯曲让外缘略微向后掠
    const y = lerp(yRoot, yEdge, spread);
    // 后缘叉口深度：中心(absS=0)凹进，叶尖(absS=1)伸出最长
    const lobeReach = lerp(1 - c.fork, 1.0, Math.pow(absS, 1.35));
    const sweepBack = c.lunate * 0.055 * Math.sin(v * Math.PI) * absS;
    const zEdge = zRoot - c.len * lobeReach - sweepBack;
    const z = lerp(zRoot, zEdge, v);
    return [0, y, z];
  }, {
    baseThickness: 0.008,
    tipThickness: 0.0012,
    rayCount: 16,
    rayAmp: 0.0022,
  });
}

/** 背鳍（按鱼种构建单背鳍、双背鳍、三背鳍、帆状背鳍或满背冠鳍） */
function addDorsalFins(b: MeshBuilder, family: FishMeshFamily) {
  const buildSingleDorsal = (
    t0: number,
    t1: number,
    maxH: number,
    shape: (u: number) => number,
    sweep = 0.04,
    uSegs = 12,
  ) => {
    addSculptedFin(b, uSegs, 5, (u, v) => {
      const t = lerp(t0, t1, u);
      const sec = fishBodyProfile(t, family);
      const zBase = FISH_Z_TAIL + t * FISH_BODY_LEN;
      const yBase = sec.topY * 0.92;
      const s = 0.14 + 0.86 * Math.max(0, shape(u));
      const h = maxH * s;
      const z = zBase - sweep * s * v * (0.4 + 0.6 * u);
      const y = yBase + h * v;
      return [0, y, z];
    }, {
      baseThickness: 0.0055,
      tipThickness: 0.001,
      rayCount: Math.max(8, uSegs),
      rayAmp: 0.0016,
    });
  };

  if (family === 'billfish') {
    // 旗鱼标志性巨型帆状背鳍
    buildSingleDorsal(0.18, 0.84, 0.44, (u) => 0.22 + 0.78 * Math.pow(Math.sin(u * Math.PI), 0.58) * (0.78 + 0.22 * Math.sin(u * Math.PI * 2.2)), 0.025, 18);
  } else if (family === 'mahi') {
    // 鲯鳅：从额头一直延伸到尾柄的连续高冠背鳍
    buildSingleDorsal(0.14, 0.84, 0.18, (u) => 0.24 + 0.76 * Math.pow(Math.sin(u * Math.PI), 0.55) * (0.76 + 0.24 * u), 0.02, 16);
  } else if (family === 'cod') {
    // 鳕鱼：三片圆润独立的背鳍
    buildSingleDorsal(0.56, 0.72, 0.095, (u) => Math.sin(u * Math.PI), 0.025, 8);
    buildSingleDorsal(0.35, 0.53, 0.080, (u) => Math.sin(u * Math.PI), 0.025, 8);
    buildSingleDorsal(0.14, 0.31, 0.068, (u) => Math.sin(u * Math.PI), 0.02, 8);
  } else if (family === 'tuna') {
    // 金枪鱼：镰刀状第一背鳍 + 弧形第二背鳍
    buildSingleDorsal(0.46, 0.68, 0.125, (u) => Math.sin(Math.pow(u, 0.62) * Math.PI), 0.06, 10);
    buildSingleDorsal(0.32, 0.44, 0.115, (u) => Math.sin(Math.pow(u, 0.55) * Math.PI), 0.055, 8);
  } else if (family === 'mackerel') {
    // 马鲛：两片独立背鳍
    buildSingleDorsal(0.50, 0.68, 0.082, (u) => Math.sin(Math.pow(u, 0.65) * Math.PI), 0.04, 8);
    buildSingleDorsal(0.32, 0.44, 0.064, (u) => Math.sin(Math.pow(u, 0.65) * Math.PI), 0.035, 6);
  } else if (family === 'perch') {
    // 海鲈：硬棘第一背鳍 + 软条第二背鳍
    buildSingleDorsal(0.46, 0.74, 0.155, (u) => Math.sin(u * Math.PI) * (0.85 + 0.15 * Math.sin(u * 18)), 0.035, 12);
    buildSingleDorsal(0.24, 0.45, 0.125, (u) => Math.sin(Math.pow(u, 0.75) * Math.PI), 0.03, 10);
  } else if (family === 'pomfret') {
    // 银鲳：前高后低的镰刀状长背鳍
    buildSingleDorsal(0.18, 0.66, 0.17, (u) => Math.sin(Math.pow(u, 0.52) * Math.PI), 0.07, 12);
  } else if (family === 'bream') {
    // 鲷鱼：连续拱形背鳍
    buildSingleDorsal(0.24, 0.74, 0.12, (u) => Math.pow(Math.sin(u * Math.PI), 0.62), 0.035, 14);
  } else {
    // silvery：两段流畅背鳍
    buildSingleDorsal(0.48, 0.70, 0.125, (u) => Math.sin(Math.pow(u, 0.65) * Math.PI), 0.045, 10);
    buildSingleDorsal(0.24, 0.46, 0.095, (u) => Math.sin(u * Math.PI), 0.035, 8);
  }
}

/** 臀鳍（贴合腹缘，按鱼种差异化） */
function addAnalFins(b: MeshBuilder, family: FishMeshFamily) {
  const buildAnal = (t0: number, t1: number, maxH: number, sweep = 0.04, uSegs = 10) => {
    addSculptedFin(b, uSegs, 4, (u, v) => {
      const t = lerp(t0, t1, u);
      const sec = fishBodyProfile(t, family);
      const zBase = FISH_Z_TAIL + t * FISH_BODY_LEN;
      const yBase = sec.botY * 0.90;
      const s = 0.14 + 0.86 * Math.sin(Math.pow(u, 0.62) * Math.PI);
      const h = maxH * s;
      const z = zBase - sweep * s * v * (0.4 + 0.6 * u);
      const y = yBase - h * v;
      return [0, y, z];
    }, {
      baseThickness: 0.0045,
      tipThickness: 0.001,
      rayCount: Math.max(6, uSegs),
      rayAmp: 0.0014,
    });
  };

  if (family === 'pomfret') {
    buildAnal(0.18, 0.64, 0.17, 0.07, 12);
  } else if (family === 'cod') {
    buildAnal(0.36, 0.54, 0.072, 0.025, 8);
    buildAnal(0.14, 0.32, 0.064, 0.02, 8);
  } else if (family === 'mahi') {
    buildAnal(0.16, 0.52, 0.115, 0.045, 10);
  } else if (family === 'tuna') {
    buildAnal(0.30, 0.43, 0.11, 0.055, 8);
  } else if (family === 'mackerel') {
    buildAnal(0.30, 0.43, 0.055, 0.035, 6);
  } else {
    buildAnal(0.20, 0.44, 0.085, 0.035, 8);
  }
}

/** 左右胸鳍（水翼状外展后掠，带自然弧度） */
function addPectoralFins(b: MeshBuilder, family: FishMeshFamily) {
  const cfg: Record<FishMeshFamily, { t: number; len: number; width: number; spread: number; drop: number }> = {
    silvery:  { t: 0.68, len: 0.19, width: 0.068, spread: 0.12, drop: 0.045 },
    pomfret:  { t: 0.66, len: 0.22, width: 0.078, spread: 0.11, drop: 0.025 },
    perch:    { t: 0.67, len: 0.16, width: 0.075, spread: 0.11, drop: 0.040 },
    bream:    { t: 0.68, len: 0.21, width: 0.068, spread: 0.12, drop: 0.035 },
    mackerel: { t: 0.69, len: 0.13, width: 0.045, spread: 0.08, drop: 0.020 },
    cod:      { t: 0.67, len: 0.15, width: 0.070, spread: 0.11, drop: 0.035 },
    mahi:     { t: 0.68, len: 0.20, width: 0.062, spread: 0.12, drop: 0.040 },
    billfish: { t: 0.68, len: 0.28, width: 0.058, spread: 0.16, drop: 0.035 },
    tuna:     { t: 0.67, len: 0.29, width: 0.064, spread: 0.17, drop: 0.020 },
  };
  const c = cfg[family];
  const sec = fishBodyProfile(c.t, family);
  const zRoot = FISH_Z_TAIL + c.t * FISH_BODY_LEN;
  const yRoot = sec.botY * 0.34;
  const xBase = sec.rx * 0.84;

  for (const side of [-1, 1] as const) {
    addSculptedFin(b, 8, 5, (u, v) => {
      // u=0 为前缘（较厚较直），u=1 为后缘（弧形收窄）
      const rootY = yRoot + (0.5 - u) * c.width * 0.55;
      const rootZ = zRoot - u * 0.035;
      const reach = c.len * (1 - 0.58 * Math.pow(u, 1.4));
      const curve = Math.sin(v * Math.PI * 0.75);
      const x = side * (xBase + c.spread * Math.pow(v, 0.82) * (1 - 0.45 * u));
      const y = rootY - c.drop * v - (u * c.width * 0.45 * curve);
      const z = rootZ - reach * v;
      return [x, y, z];
    }, {
      baseThickness: 0.0022,
      tipThickness: 0.0007,
      rayCount: 8,
      rayAmp: 0.0006,
    });
  }
}

/** 左右腹鳍（Pelvic Fins）：贴近腹前部，让鱼类剪影瞬间更真实 */
function addPelvicFins(b: MeshBuilder, family: FishMeshFamily) {
  if (family === 'pomfret') return; // 成年银鲳无腹鳍，符合真实鱼类学特征！
  const t = family === 'billfish' ? 0.66 : family === 'cod' ? 0.68 : 0.60;
  const sec = fishBodyProfile(t, family);
  const zRoot = FISH_Z_TAIL + t * FISH_BODY_LEN;
  const yRoot = sec.botY * 0.88;
  const len = family === 'billfish' ? 0.22 : family === 'tuna' ? 0.11 : 0.12;
  const spread = family === 'billfish' ? 0.025 : 0.045;
  const drop = family === 'billfish' ? 0.10 : 0.065;

  for (const side of [-1, 1] as const) {
    addSculptedFin(b, 6, 4, (u, v) => {
      const reach = len * (1 - 0.55 * u);
      const x = side * (sec.rx * 0.28 + spread * v * (1 - 0.4 * u));
      const y = yRoot - (u * 0.008) - drop * Math.pow(v, 0.85) * (1 - 0.35 * u);
      const z = zRoot - u * 0.028 - reach * v;
      return [x, y, z];
    }, {
      baseThickness: 0.0018,
      tipThickness: 0.0006,
      rayCount: 6,
      rayAmp: 0.0005,
    });
  }
}

/** 鱼种专属解剖特征（旗鱼长枪吻、金枪鱼/马鲛小脂鳍、鳕鱼颌须） */
function addSpeciesFeatures(b: MeshBuilder, family: FishMeshFamily) {
  // 1) 旗鱼：标志性长枪上吻 + 尖锐下颌
  if (family === 'billfish') {
    addTaperedCone(b, [0, 0.012, FISH_Z_HEAD - 0.03], [0, 0.016, FISH_Z_HEAD + 0.44], 0.016, 0.013, 10, 8);
    addTaperedCone(b, [0, -0.014, FISH_Z_HEAD - 0.03], BILLFISH_LOWER_JAW_TIP, 0.012, 0.009, 8, 5);
  }

  // 2) 金枪鱼 & 马鲛：背腹两排小脂鳍（Finlets）
  if (family === 'tuna' || family === 'mackerel') {
    const count = family === 'tuna' ? 7 : 5;
    const hScale = family === 'tuna' ? 0.032 : 0.022;
    for (let i = 0; i < count; i++) {
      const t = 0.07 + i * 0.034;
      const sec = fishBodyProfile(t, family);
      const z = FISH_Z_TAIL + t * FISH_BODY_LEN;
      const sFn = (u: number) => 0.55 + 0.45 * Math.sin(u * Math.PI);
      addSculptedFin(b, 3, 2, (u, v) => [0, sec.topY * 0.90 + hScale * sFn(u) * v, z + u * 0.020 - v * 0.006 * sFn(u)], { baseThickness: 0.0018, tipThickness: 0.0006, rayCount: 2, rayAmp: 0.0002 });
      addSculptedFin(b, 3, 2, (u, v) => [0, sec.botY * 0.90 - hScale * 0.85 * sFn(u) * v, z + u * 0.020 - v * 0.006 * sFn(u)], { baseThickness: 0.0018, tipThickness: 0.0006, rayCount: 2, rayAmp: 0.0002 });
    }
  }

  // 3) 鳕鱼：下颌触须（Chin barbel）
  if (family === 'cod') {
    const t = 0.86;
    const sec = fishBodyProfile(t, family);
    const zChin = FISH_Z_TAIL + t * FISH_BODY_LEN;
    addTaperedCone(b, [0, sec.botY * 0.85, zChin], [0, sec.botY - 0.075, zChin - 0.018], 0.006, 0.006, 6, 4);
  }
}

/**
 * 纯程序化写实鱼类 3D 网格（基准长 ~1m，鱼头朝 +Z，鱼背朝 +Y）。
 * 采用高密流线放样躯干 + 精确差分法线 + 鳃盖/嘴裂/尾柄隆起塑形 + 曲面鳍条鱼鳍 + 精准对齐 3D 眼球。
 */
export function buildFishMesh(family: FishMeshFamily, reefDetail?: { rings: number; segments: number }): MeshAsset {
  const b = createBuilder();
  const rings = reefDetail?.rings ?? 36;
  const segs = reefDetail?.segments ?? 24;

  // 1) 预计算放样顶点矩阵并用中心差分计算精确平滑表面法线
  const stride = segs + 1;
  const grid: Vec3[] = new Array((rings + 1) * stride);
  for (let ir = 0; ir <= rings; ir++) {
    const t = ir / rings;
    for (let is = 0; is <= segs; is++) {
      const a = (is / segs) * Math.PI * 2;
      grid[ir * stride + is] = sampleBodyPoint(t, a, family);
    }
  }

  const ringStart: number[] = [];
  for (let ir = 0; ir <= rings; ir++) {
    ringStart.push(b.verts.length / 8);
    const irPrev = Math.max(0, ir - 1);
    const irNext = Math.min(rings, ir + 1);
    for (let is = 0; is <= segs; is++) {
      const p = grid[ir * stride + is]!;
      const pT0 = grid[irPrev * stride + is]!;
      const pT1 = grid[irNext * stride + is]!;
      const isPrev = (is - 1 + segs) % segs;
      const isNext = (is + 1) % segs;
      const pA0 = grid[ir * stride + isPrev]!;
      const pA1 = grid[ir * stride + isNext]!;

      // dP/dt 与 dP/da 的叉积指向外法线
      const dtX = pT1[0] - pT0[0], dtY = pT1[1] - pT0[1], dtZ = pT1[2] - pT0[2];
      const daX = pA1[0] - pA0[0], daY = pA1[1] - pA0[1], daZ = pA1[2] - pA0[2];
      let nx = daY * dtZ - daZ * dtY;
      let ny = daZ * dtX - daX * dtZ;
      let nz = daX * dtY - daY * dtX;
      if (Math.hypot(nx, ny, nz) < 1e-6) {
        nx = 0; ny = 0; nz = ir === rings ? 1 : -1;
      }
      const [u, v] = fishSideUV(p[2], p[1]);
      b.pushVert(p[0], p[1], p[2], nx, ny, nz, u, v);
    }
  }

  for (let ir = 0; ir < rings; ir++) {
    const r0 = ringStart[ir]!;
    const r1 = ringStart[ir + 1]!;
    for (let is = 0; is < segs; is++) {
      const a = r0 + is;
      const b0 = a + 1;
      const c = r1 + is;
      const d = c + 1;
      // (b0 - a) 沿 +da，(c - a) 沿 +dt => da × dt 指向鱼体外侧（严格朝外 CCW）
      b.pushTri(a, b0, c);
      b.pushTri(b0, d, c);
    }
  }

  // 2) 全套曲面鱼鳍（尾鳍、背鳍、臀鳍、双侧胸鳍、双侧腹鳍）
  addCaudalFin(b, family);
  addDorsalFins(b, family);
  addAnalFins(b, family);
  addPectoralFins(b, family);
  addPelvicFins(b, family);

  // 3) 精准对齐贴图虹膜/瞳孔的高精度双侧 3D 眼球
  if (!reefDetail) {
    addEye(b, 1, family);
    addEye(b, -1, family);
  }

  // 4) 鱼种专属特征（旗鱼长枪吻、金枪鱼/马鲛小脂鳍、鳕鱼颌须）
  addSpeciesFeatures(b, family);

  return meshFromInterleaved(new Float32Array(b.verts), new Uint16Array(b.idx)).unwrap();
}

/** 纯程序化双锥浮漂网格（高约 0.34m，重心在水面附近）。 */
export function buildBobberMesh(): MeshAsset {
  const b = createBuilder();
  const profile: readonly (readonly [number, number])[] = [
    [-0.14, 0.004],
    [-0.08, 0.014],
    [-0.02, 0.042],
    [0.03, 0.046],
    [0.07, 0.032],
    [0.10, 0.010],
    [0.24, 0.008],
    [0.26, 0.003],
  ];
  const segs = 12;
  const rings: number[] = [];
  for (let ir = 0; ir < profile.length; ir++) {
    const [y, r] = profile[ir]!;
    rings.push(b.verts.length / 8);
    for (let is = 0; is <= segs; is++) {
      const a = (is / segs) * Math.PI * 2;
      b.pushVert(Math.cos(a) * r, y, Math.sin(a) * r, Math.cos(a), 0.15, Math.sin(a), is / segs, ir / (profile.length - 1));
    }
  }
  for (let ir = 0; ir < profile.length - 1; ir++) {
    const r0 = rings[ir]!, r1 = rings[ir + 1]!;
    for (let is = 0; is < segs; is++) {
      b.pushTri(r0 + is, r1 + is, r0 + is + 1);
      b.pushTri(r0 + is + 1, r1 + is, r1 + is + 1);
    }
  }
  return meshFromInterleaved(new Float32Array(b.verts), new Uint16Array(b.idx)).unwrap();
}

/** 纯程序化水面涟漪环（半径 0.72→1.0m 的薄圆环，用于落水/咬钩/鱼跃水花）。 */
export function buildWaterRippleMesh(): MeshAsset {
  const b = createBuilder();
  const segs = 28;
  const rIn = 0.72;
  const rOut = 1.0;
  for (let i = 0; i <= segs; i++) {
    const a = (i / segs) * Math.PI * 2;
    const c = Math.cos(a), s = Math.sin(a);
    b.pushVert(c * rIn, 0.02, s * rIn, 0, 1, 0, i / segs, 0);
    b.pushVert(c * rOut, 0.02, s * rOut, 0, 1, 0, i / segs, 1);
  }
  for (let i = 0; i < segs; i++) {
    const a = i * 2, b0 = a + 1, c = a + 2, d = a + 3;
    b.pushTri(a, c, b0);
    b.pushTri(b0, c, d);
  }
  return meshFromInterleaved(new Float32Array(b.verts), new Uint16Array(b.idx)).unwrap();
}

/**
 * 出海第一人称局部船舷（策划 §4.3：仅手旁前下方局部玻璃钢船舷，不展示整船/第三人称）。
 * 围绕钓位形成柔和弧形船舷边缘（半径 1.45m，位于脚下到腰际），强化海上乘船实感。
 */
export function buildOffshoreGunwaleMesh(): MeshAsset {
  const b = createBuilder();
  const segs = 24;
  const rIn = 1.32;
  const rOut = 1.56;
  const yBot = -1.15;
  const yTop = -0.68;
  const startA = -Math.PI * 0.78;
  const endA = Math.PI * 0.78;

  const pushStrip = (
    f0: (a: number) => readonly [number, number, number],
    f1: (a: number) => readonly [number, number, number],
    fn: (a: number) => readonly [number, number, number],
  ) => {
    const base = b.verts.length / 8;
    for (let i = 0; i <= segs; i++) {
      const u = i / segs;
      const a = startA + (endA - startA) * u;
      const p0 = f0(a);
      const p1 = f1(a);
      const n = fn(a);
      b.pushVert(p0[0], p0[1], p0[2], n[0], n[1], n[2], u, 0);
      b.pushVert(p1[0], p1[1], p1[2], n[0], n[1], n[2], u, 1);
    }
    for (let i = 0; i < segs; i++) {
      const k = base + i * 2;
      b.pushTri(k, k + 2, k + 1);
      b.pushTri(k + 1, k + 2, k + 3);
    }
  };

  // 顶面压条（前向为 -Z：x = sin(a)*r, z = -cos(a)*r）
  pushStrip(
    a => [Math.sin(a) * rIn, yTop, -Math.cos(a) * rIn],
    a => [Math.sin(a) * rOut, yTop, -Math.cos(a) * rOut],
    () => [0, 1, 0],
  );
  // 内侧舷壁
  pushStrip(
    a => [Math.sin(a) * rIn, yBot, -Math.cos(a) * rIn],
    a => [Math.sin(a) * rIn, yTop, -Math.cos(a) * rIn],
    a => [-Math.sin(a), 0, Math.cos(a)],
  );
  // 外侧舷壁
  pushStrip(
    a => [Math.sin(a) * rOut, yTop, -Math.cos(a) * rOut],
    a => [Math.sin(a) * rOut, yBot, -Math.cos(a) * rOut],
    a => [Math.sin(a), 0, -Math.cos(a)],
  );

  return meshFromInterleaved(new Float32Array(b.verts), new Uint16Array(b.idx)).unwrap();
}

/**
 * 船体破浪侧向飞溅水花翼（Chine Spray）：
 * 船朝 -Z 高速滑行时，从船首水线舭部（z=-2.2m）向两侧上方翻卷抛射的双层立体弧形水花幕（side = -1 左舷 / +1 右舷）。
 */
export function buildBoatChineSprayMesh(side: -1 | 1): MeshAsset {
  const b = createBuilder();
  const vSegs = 20;
  const uSegs = 8;

  const addSheet = (heightGain: number, outGain: number, zStart: number, zEnd: number) => {
    const cols = uSegs + 1;
    const base = b.verts.length / 8;
    const pts: Vec3[] = [];
    for (let iv = 0; iv <= vSegs; iv++) {
      const v = iv / vSegs;
      const z = lerp(zStart, zEnd, v);
      // 船壳半宽包络：前尖（-2.2m）向舭部中后段（+1.5m..+4.8m）张开
      const hullHalfW = 0.72 + 0.62 * Math.sin(Math.min(1, v * 1.18) * Math.PI * 0.62) + v * 0.55;
      const arcProfile = Math.sin(Math.pow(v, 0.68) * Math.PI);
      for (let iu = 0; iu <= uSegs; iu++) {
        const u = iu / uSegs;
        // 抛物线翻卷水花：先向斜上方喷射，外缘受重力微下垂
        const out = outGain * Math.pow(u, 1.08) * (0.35 + 0.95 * v);
        const arch = Math.sin(u * Math.PI * 0.82) * heightGain * arcProfile;
        const x = side * (hullHalfW + out);
        const y = 0.03 + arch;
        pts.push([x, y, z]);
      }
    }
    for (let iv = 0; iv <= vSegs; iv++) {
      const v = iv / vSegs;
      const iv0 = Math.max(0, iv - 1);
      const iv1 = Math.min(vSegs, iv + 1);
      for (let iu = 0; iu <= uSegs; iu++) {
        const u = iu / uSegs;
        const iu0 = Math.max(0, iu - 1);
        const iu1 = Math.min(uSegs, iu + 1);
        const p = pts[iv * cols + iu]!;
        const pU0 = pts[iv * cols + iu0]!;
        const pU1 = pts[iv * cols + iu1]!;
        const pV0 = pts[iv0 * cols + iu]!;
        const pV1 = pts[iv1 * cols + iu]!;
        const ux = pU1[0] - pU0[0], uy = pU1[1] - pU0[1], uz = pU1[2] - pU0[2];
        const vx = pV1[0] - pV0[0], vy = pV1[1] - pV0[1], vz = pV1[2] - pV0[2];
        let nx = uy * vz - uz * vy;
        let ny = uz * vx - ux * vz;
        let nz = ux * vy - uy * vx;
        if (ny < 0) { nx = -nx; ny = -ny; nz = -nz; }
        if (Math.hypot(nx, ny, nz) < 1e-6) { nx = 0; ny = 1; nz = 0; }
        b.pushVert(p[0], p[1], p[2], nx, ny, nz, u, v);
      }
    }
    for (let iv = 0; iv < vSegs; iv++) {
      for (let iu = 0; iu < uSegs; iu++) {
        const a = base + iv * cols + iu;
        const b0 = a + 1;
        const c = a + cols;
        const d = c + 1;
        if (side > 0) {
          b.pushTri(a, c, b0);
          b.pushTri(b0, c, d);
        } else {
          b.pushTri(a, b0, c);
          b.pushTri(b0, d, c);
        }
      }
    }
  };

  // 内层高扬主破浪水墙 + 外层低掠飞溅水雾，自船首水线处把海水向左右两侧劈开
  addSheet(1.15, 2.6, -3.4, 5.4);
  addSheet(0.58, 3.8, -2.2, 6.4);

  return meshFromInterleaved(new Float32Array(b.verts), new Uint16Array(b.idx)).unwrap();
}

/**
 * 船尾双舷外机螺旋桨翻滚白浪柱（Rooster Tail）：
 * 起点 z=0 贴合船尾双机螺旋桨出水口，沿 +Z 延伸至 z=1（运行时按速度拉伸），中部高高拱起翻腾白沫。
 */
export function buildBoatRoosterTailMesh(): MeshAsset {
  const b = createBuilder();
  const vSegs = 18;
  const uSegs = 10;
  const cols = uSegs + 1;
  const pts: Vec3[] = [];

  for (let iv = 0; iv <= vSegs; iv++) {
    const v = iv / vSegs;
    const halfW = lerp(0.92, 2.35, Math.pow(v, 0.78));
    const plumeH = 0.85 * Math.sin(Math.pow(v, 0.52) * Math.PI) * (1 - 0.30 * v);
    for (let iu = 0; iu <= uSegs; iu++) {
      const u = iu / uSegs;
      const s = u * 2 - 1;
      // 双螺旋桨双峰喷流叠加中央汇流隆起
      const twinPeak = 0.72 + 0.28 * Math.cos(s * Math.PI * 1.6);
      const dome = Math.max(0, 1 - s * s);
      const x = s * halfW;
      const y = 0.04 + plumeH * dome * twinPeak;
      pts.push([x, y, v]);
    }
  }

  for (let iv = 0; iv <= vSegs; iv++) {
    const v = iv / vSegs;
    const iv0 = Math.max(0, iv - 1);
    const iv1 = Math.min(vSegs, iv + 1);
    for (let iu = 0; iu <= uSegs; iu++) {
      const u = iu / uSegs;
      const iu0 = Math.max(0, iu - 1);
      const iu1 = Math.min(uSegs, iu + 1);
      const p = pts[iv * cols + iu]!;
      const pU0 = pts[iv * cols + iu0]!;
      const pU1 = pts[iv * cols + iu1]!;
      const pV0 = pts[iv0 * cols + iu]!;
      const pV1 = pts[iv1 * cols + iu]!;
      const ux = pU1[0] - pU0[0], uy = pU1[1] - pU0[1], uz = pU1[2] - pU0[2];
      const vx = pV1[0] - pV0[0], vy = pV1[1] - pV0[1], vz = pV1[2] - pV0[2];
      let nx = uy * vz - uz * vy;
      let ny = uz * vx - ux * vz;
      let nz = ux * vy - uy * vx;
      if (ny < 0) { nx = -nx; ny = -ny; nz = -nz; }
      if (Math.hypot(nx, ny, nz) < 1e-6) { nx = 0; ny = 1; nz = 0; }
      b.pushVert(p[0], p[1], p[2], nx, ny, nz, u, v);
    }
  }

  for (let iv = 0; iv < vSegs; iv++) {
    for (let iu = 0; iu < uSegs; iu++) {
      const a = iv * cols + iu;
      const b0 = a + 1;
      const c = a + cols;
      const d = c + 1;
      b.pushTri(a, c, b0);
      b.pushTri(b0, c, d);
    }
  }
  return meshFromInterleaved(new Float32Array(b.verts), new Uint16Array(b.idx)).unwrap();
}

/**
 * 单片水面泡沫贴片，运行时单独采样所在位置的海浪高度与斜率。
 */
export function buildBoatWakePatchMesh(): MeshAsset {
  const b = createBuilder();
  const vSegs = 5;
  const uSegs = 5;
  const cols = uSegs + 1;
  for (let iv = 0; iv <= vSegs; iv++) {
    const v = iv / vSegs;
    for (let iu = 0; iu <= uSegs; iu++) {
      const u = iu / uSegs;
      b.pushVert(u - 0.5, 0, v - 0.5, 0, 1, 0, u, v);
    }
  }
  for (let iv = 0; iv < vSegs; iv++) {
    for (let iu = 0; iu < uSegs; iu++) {
      const a = iv * cols + iu;
      const b0 = a + 1;
      const c = a + cols;
      const d = c + 1;
      b.pushTri(a, c, b0);
      b.pushTri(b0, c, d);
    }
  }
  return meshFromInterleaved(new Float32Array(b.verts), new Uint16Array(b.idx)).unwrap();
}
