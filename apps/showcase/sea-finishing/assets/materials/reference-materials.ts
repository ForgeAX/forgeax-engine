import { Materials } from '@forgeax/engine/render';
import type { MaterialAsset, TextureAsset } from '@forgeax/engine/types';
import { HarborReference as cfg } from '../shared/game-config.ts';
import { assetGuid, guidText } from '../shared/asset-refs.ts';
import { PACKAGE_IDS } from '../shared/package-ids.ts';
import { seeded } from '../geometry/reference-mesh.ts';
import { t } from '../shared/i18n.ts';
import { SIGN_FONT, signTextWidth } from '../shared/sign-font.ts';
import { buildFishBuyerPatternMaterial } from './fish-buyer-textures.ts';

type PatternValue = {
  readonly color: number[];
  readonly roughness: number;
  readonly metallic: number;
  readonly grain?: number;
  readonly pattern?: string;
  readonly emissive?: number[];
  readonly emissiveIntensity?: number;
  readonly opacity?: number;
  readonly textureSize?: number;
  readonly normalScale?: number;
  readonly strandContrast?: number;
  readonly [key: string]: unknown;
};

const clamp01 = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x);
const mix = (a: number, b: number, t: number) => a + (b - a) * t;

/** sRGB 十六进制色 → 线性 RGB（贴图数据为 linear 颜色空间）。 */
function hexLinear(hex: string): [number, number, number] {
  const h = hex.replace('#', '');
  const n = parseInt(h.length === 3 ? h.replace(/(.)/g, '$1$1') : h, 16);
  const srgb = [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
  return [srgb[0]! ** 2.2, srgb[1]! ** 2.2, srgb[2]! ** 2.2];
}

/**
 * 按配表 materials.*.pattern 生成程序化基础色贴图与（可选）法线贴图。
 * 坐标约定：u/v 均为 0..1 周期性坐标；每个 pattern 自行描述物理尺度（1 UV = 1 m 供盒体复用）。
 */
function cookPattern(
  value: PatternValue,
  size: number,
): { color: Uint8Array; normal: Uint8Array | null } {
  const hash2 = (x: number, y: number, salt: number) => {
    let n = Math.imul(x | 0, 374761393) ^ Math.imul(y | 0, 668265263) ^ Math.imul(salt | 0, 2246822519) ^ 0x9e3779b1;
    n = Math.imul(n ^ (n >>> 13), 1274126177);
    return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
  };
  const hash1 = (x: number, salt = 1) => hash2(x | 0, 91, salt);
  const pnoise = (u: number, v: number, px: number, py: number) => {
    const x = u * px, y = v * py;
    const ax = Math.floor(x), ay = Math.floor(y);
    const fx = x - ax, fy = y - ay;
    const sx = fx * fx * (3 - 2 * fx), sy = fy * fy * (3 - 2 * fy);
    const h = (i: number, j: number) =>
      hash2(((i % px) + px) % px, ((j % py) + py) % py, px * 31 + py * 17 + 7);
    const a = h(ax, ay), b = h(ax + 1, ay), c = h(ax, ay + 1), d = h(ax + 1, ay + 1);
    return mix(mix(a, b, sx), mix(c, d, sx), sy);
  };
  const pfbm = (u: number, v: number, px: number, py: number, oct = 3) => {
    let sum = 0, amp = 0.5, norm = 0, fx = px, fy = py;
    for (let o = 0; o < oct; o++) {
      sum += pnoise(u, v, fx, fy) * amp;
      norm += amp;
      amp *= 0.5;
      fx *= 2;
      fy *= 2;
    }
    return sum / norm;
  };

  const base = value.color as [number, number, number];
  const pattern = value.pattern;
  const colorData = new Uint8Array(size * size * 4);
  let heightData: Float32Array | null = null;
  let normalStrength = 0;

  const setPx = (x: number, y: number, c: readonly [number, number, number]) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    const o = (y * size + x) * 4;
    colorData[o] = Math.round(clamp01(c[0]) * 255);
    colorData[o + 1] = Math.round(clamp01(c[1]) * 255);
    colorData[o + 2] = Math.round(clamp01(c[2]) * 255);
    colorData[o + 3] = 255;
  };
  const fillRect = (u0: number, v0: number, u1: number, v1: number, c: readonly [number, number, number], mod = 1) => {
    const x0 = Math.max(0, Math.floor(u0 * size));
    const x1 = Math.min(size, Math.ceil(u1 * size));
    const y0 = Math.max(0, Math.floor(v0 * size));
    const y1 = Math.min(size, Math.ceil(v1 * size));
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const o = (y * size + x) * 4;
        colorData[o] = Math.round(clamp01(c[0] * mod) * 255);
        colorData[o + 1] = Math.round(clamp01(c[1] * mod) * 255);
        colorData[o + 2] = Math.round(clamp01(c[2] * mod) * 255);
        colorData[o + 3] = 255;
      }
    }
  };

  const height = (u: number, v: number): number => {
    switch (pattern) {
      case 'planks': {
        const p = value.planks as { rows: number; grain: number; gap: number; weather: number; hue: number };
        const rv = v * p.rows;
        const ly = rv - Math.floor(rv);
        const edge = Math.min(ly, 1 - ly);
        const boardDrop = edge < p.gap * 0.5 ? 0 : edge < p.gap ? (edge - p.gap * 0.5) / (p.gap * 0.5) : 1;
        const grain = pfbm(u, v, 4, 64, 3) * 0.7 + pfbm(u, v, 9, 128, 2) * 0.3;
        return boardDrop * (0.65 + 0.35 * grain);
      }
      case 'wood': {
        const grain = pfbm(u, v, 3, 32, 3) * 0.7 + pfbm(u, v, 7, 72, 2) * 0.3;
        return grain;
      }
      case 'corrugated': {
        const c = value.corrugated as { ribs: number };
        const wave = Math.sin(u * Math.PI * 2 * c.ribs);
        return 0.5 + wave * 0.5;
      }
      case 'rust':
        return pfbm(u, v, 8, 8, 4) * 0.6 + pfbm(u, v, 24, 24, 2) * 0.4;
      case 'twill': {
        const t = value.threads as number;
        return 0.5 + Math.sin((u + v) * Math.PI * 2 * t) * 0.5;
      }
      case 'plaid': {
        const pl = value.plaid as { repeats: number };
        const t = pl.repeats * 14;
        return 0.5 + Math.sin((u + v) * Math.PI * 2 * t) * 0.5;
      }
      case 'leather':
        return pfbm(u, v, 5, 5, 3) * 0.55 + pfbm(u, v, 34, 34, 2) * 0.45;
      case 'hair':
        return pfbm(u, v, 64, 3, 2) * 0.65 + pfbm(u, v, 28, 7, 2) * 0.35;
      case 'skin':
        return pfbm(u, v, 60, 60, 2);
      default:
        return 0;
    }
  };

    const mix3 = (a: readonly number[], b: readonly number[], k: number): [number, number, number] => [
    mix(a[0]!, b[0]!, k), mix(a[1]!, b[1]!, k), mix(a[2]!, b[2]!, k),
  ];
  const putRaw = (fx: number, fy: number, c: readonly number[], alpha = 1) => {
    const x = Math.round(fx), y = Math.round(fy);
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    const o = (y * size + x) * 4;
    colorData[o] = Math.round(clamp01(c[0]!) * 255);
    colorData[o + 1] = Math.round(clamp01(c[1]!) * 255);
    colorData[o + 2] = Math.round(clamp01(c[2]!) * 255);
    colorData[o + 3] = Math.round(clamp01(alpha) * 255);
  };
  const stampDisc = (cx: number, cy: number, r: number, c: readonly number[], alpha = 1) => {
    const x0 = Math.max(0, Math.floor(cx - r)), x1 = Math.min(size - 1, Math.ceil(cx + r));
    const y0 = Math.max(0, Math.floor(cy - r)), y1 = Math.min(size - 1, Math.ceil(cy + r));
    const rr = r * r;
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const dx = x - cx, dy = y - cy;
      if (dx * dx + dy * dy <= rr) putRaw(x, y, c, alpha);
    }
  };
  const stampEllipse = (cx: number, cy: number, rx: number, ry: number, c: readonly number[], angle = 0) => {
    const R = Math.max(rx, ry);
    const x0 = Math.max(0, Math.floor(cx - R)), x1 = Math.min(size - 1, Math.ceil(cx + R));
    const y0 = Math.max(0, Math.floor(cy - R)), y1 = Math.min(size - 1, Math.ceil(cy + R));
    const ca = Math.cos(angle), sa = Math.sin(angle);
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const dx = x - cx, dy = y - cy;
      const ex = (dx * ca + dy * sa) / rx, ey = (-dx * sa + dy * ca) / ry;
      if (ex * ex + ey * ey <= 1) putRaw(x, y, c);
    }
  };
  const stampLine = (x0: number, y0: number, x1: number, y1: number, w: number, c: readonly number[]) => {
    const len = Math.hypot(x1 - x0, y1 - y0) || 1;
    const steps = Math.max(1, Math.ceil(len / Math.max(0.8, w * 0.35)));
    for (let k = 0; k <= steps; k++) {
      const t = k / steps;
      stampDisc(x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, w / 2, c);
    }
  };

switch (pattern) {
    case 'planks': {
      normalStrength = 7;
      heightData = new Float32Array(size * size);
      const p = value.planks as { rows: number; grain: number; weather: number; gap: number; hue: number };
      const salt = (value.color as number[]).join('').length * 7 + 3;
      for (let y = 0; y < size; y++) {
        const v = (y + 0.5) / size;
        const rv = v * p.rows;
        const row = Math.floor(rv);
        const ly = rv - row;
        const tone = 0.84 + hash1(row, salt) * 0.30;
        const hue = (hash1(row, salt + 9) - 0.5) * 2 * p.hue;
        for (let x = 0; x < size; x++) {
          const u = (x + 0.5) / size;
          const i = y * size + x;
          heightData[i] = height(u, v);
          const edge = Math.min(ly, 1 - ly);
          const gap = edge < p.gap ? 0.30 : edge < p.gap * 1.7 ? 0.72 : 1;
          const grain = pfbm(u, v, 4, 64, 3) * 0.72 + pfbm(u, v, 9, 128, 2) * 0.28;
          const grainShade = 1 + (grain - 0.5) * 1.05 * p.grain;
          const weather = (pfbm(u, v, 4, 4, 3) - 0.5) * p.weather;
          // 偶尔的木板对接缝
          const jointU = hash1(row, salt + 23);
          const joint = Math.abs(u - jointU) < 0.0035 ? 0.45 : 1;
          const fine = 0.94 + pnoise(u, v, 96, 96) * 0.12;
          const mul = tone * gap * grainShade * joint * fine;
          const o = i * 4;
          colorData[o] = Math.round(clamp01((base[0] * mul + weather * 0.10 + hue * 0.05)) * 255);
          colorData[o + 1] = Math.round(clamp01((base[1] * mul + weather * 0.11 + hue * 0.02)) * 255);
          colorData[o + 2] = Math.round(clamp01((base[2] * mul + weather * 0.12 - hue * 0.03)) * 255);
          colorData[o + 3] = 255;
        }
      }
      break;
    }
    case 'wood': {
      normalStrength = 5;
      const w = value.wood as { grain: number; knot: number };
      heightData = new Float32Array(size * size);
      for (let y = 0; y < size; y++) {
        const v = (y + 0.5) / size;
        for (let x = 0; x < size; x++) {
          const u = (x + 0.5) / size;
          const i = y * size + x;
          heightData[i] = height(u, v);
          const streak = pfbm(u, v, 3, 32, 3) * 0.7 + pfbm(u, v, 7, 72, 2) * 0.3;
          const blotch = pfbm(u, v, 3, 3, 3);
          const mul = (0.80 + streak * 0.42 * w.grain) * (0.86 + blotch * 0.28) * (0.94 + pnoise(u, v, 80, 80) * 0.12);
          const knot = Math.max(0, 1 - Math.abs(pfbm(u, v, 4, 4, 2) - 0.5) * 9) * w.knot; // sparse dark rings
          const kMul = 1 - knot * 0.35;
          const o = i * 4;
          colorData[o] = Math.round(clamp01(base[0] * mul * kMul) * 255);
          colorData[o + 1] = Math.round(clamp01(base[1] * mul * kMul) * 255);
          colorData[o + 2] = Math.round(clamp01(base[2] * mul * kMul) * 255);
          colorData[o + 3] = 255;
        }
      }
      break;
    }
    case 'corrugated': {
      normalStrength = 9;
      const c = value.corrugated as { ribs: number; rustColor: number[]; rustAmount: number };
      const rustC = c.rustColor as [number, number, number];
      heightData = new Float32Array(size * size);
      for (let y = 0; y < size; y++) {
        const v = (y + 0.5) / size;
        for (let x = 0; x < size; x++) {
          const u = (x + 0.5) / size;
          const i = y * size + x;
          const wave = Math.sin(u * Math.PI * 2 * c.ribs);
          heightData[i] = 0.5 + wave * 0.5;
          const streak = pfbm(u, v, 14, 2, 3);
          const blotch = pfbm(u, v, 3, 2, 3);
          const seam = Math.abs(u - 0.5) < 0.006 ? 0.62 : 1;
          const ribShade = 0.86 + 0.14 * (0.5 + 0.5 * wave);
          // rust 区域：阈值化低/中频噪声 + 下沿流锈
          const rustRaw = blotch * 0.75 + streak * 0.25;
          const rust = clamp01((rustRaw - (1 - c.rustAmount * 1.05)) / 0.10);
          const rustShade = 0.70 + pfbm(u, v, 26, 26, 2) * 0.6;
          const galv = 0.82 + streak * 0.35;
          const mul = ribShade * seam * galv * (0.92 + pnoise(u, v, 64, 64) * 0.14);
          let r = base[0] * mul, g = base[1] * mul, b = base[2] * mul;
          r = mix(r, rustC[0] * rustShade, rust);
          g = mix(g, rustC[1] * rustShade, rust);
          b = mix(b, rustC[2] * rustShade, rust);
          const o = i * 4;
          colorData[o] = Math.round(clamp01(r) * 255);
          colorData[o + 1] = Math.round(clamp01(g) * 255);
          colorData[o + 2] = Math.round(clamp01(b) * 255);
          colorData[o + 3] = 255;
        }
      }
      break;
    }
    case 'rust': {
      normalStrength = 6;
      heightData = new Float32Array(size * size);
      const dark: [number, number, number] = [0.20, 0.085, 0.04];
      const bright: [number, number, number] = [0.48, 0.22, 0.085];
      for (let y = 0; y < size; y++) {
        const v = (y + 0.5) / size;
        for (let x = 0; x < size; x++) {
          const u = (x + 0.5) / size;
          const i = y * size + x;
          heightData[i] = height(u, v);
          const n1 = pfbm(u, v, 6, 6, 4);
          const n2 = pfbm(u, v, 28, 28, 2);
          const t = clamp01(n1 * 1.4 - 0.2 + (n2 - 0.5) * 0.4);
          const pit = 0.72 + n2 * 0.56;
          const o = i * 4;
          colorData[o] = Math.round(clamp01(mix(dark[0], bright[0], t) * pit) * 255);
          colorData[o + 1] = Math.round(clamp01(mix(dark[1], bright[1], t) * pit) * 255);
          colorData[o + 2] = Math.round(clamp01(mix(dark[2], bright[2], t) * pit) * 255);
          colorData[o + 3] = 255;
        }
      }
      break;
    }
    case 'twill': {
      normalStrength = 1.2;
      heightData = new Float32Array(size * size);
      const t = value.threads as number;
      for (let y = 0; y < size; y++) {
        const v = (y + 0.5) / size;
        for (let x = 0; x < size; x++) {
          const u = (x + 0.5) / size;
          const i = y * size + x;
          const rib = Math.sin((u + v) * Math.PI * 2 * t);
          const cross = Math.sin((u - v) * Math.PI * 2 * t * 0.5 + 1.1);
          heightData[i] = 0.5 + rib * 0.35 + cross * 0.15;
          const mottle = pfbm(u, v, 5, 5, 3) - 0.5;
          const fuzz = pnoise(u, v, 64, 64) - 0.5;
          // 细腻织物：低频色差为主，织纹仅提供极轻微的明暗起伏
          const mul = (1 + rib * 0.012 + cross * 0.008) * (1 + mottle * 0.11) * (1 + fuzz * 0.08);
          const o = i * 4;
          colorData[o] = Math.round(clamp01(base[0] * mul) * 255);
          colorData[o + 1] = Math.round(clamp01(base[1] * mul) * 255);
          colorData[o + 2] = Math.round(clamp01(base[2] * mul) * 255);
          colorData[o + 3] = 255;
        }
      }
      break;
    }
    case 'plaid': {
      normalStrength = 2.5;
      heightData = new Float32Array(size * size);
      const pl = value.plaid as {
        repeats: number;
        base: number[];
        band: number[];
        cross: number[];
        line: number[];
      };
      const weaveFreq = pl.repeats * 14;
      for (let y = 0; y < size; y++) {
        const v = (y + 0.5) / size;
        for (let x = 0; x < size; x++) {
          const u = (x + 0.5) / size;
          const i = y * size + x;
          const uu = (((u * pl.repeats) % 1) + 1) % 1;
          const vv = (((v * pl.repeats) % 1) + 1) % 1;
          const bandX = uu < 0.42, bandY = vv < 0.42;
          const thinX = uu > 0.68 && uu < 0.75, thinY = vv > 0.68 && vv < 0.75;
          const weave = Math.sin((u + v) * Math.PI * 2 * weaveFreq);
          heightData[i] = 0.5 + weave * 0.5;
          const rgb = bandX && bandY ? pl.cross : bandX || bandY ? pl.band : thinX || thinY ? pl.line : pl.base;
          const fuzz = pnoise(u, v, 80, 80) - 0.5;
          const mul = (0.90 + weave * 0.07) * (1 + fuzz * 0.12);
          // 粗花呢绒感：亮部偏灰红
          const o = i * 4;
          colorData[o] = Math.round(clamp01((rgb[0]! * mul)) * 255);
          colorData[o + 1] = Math.round(clamp01((rgb[1]! * mul)) * 255);
          colorData[o + 2] = Math.round(clamp01((rgb[2]! * mul)) * 255);
          colorData[o + 3] = 255;
        }
      }
      break;
    }
    case 'leather': {
      normalStrength = 4;
      heightData = new Float32Array(size * size);
      for (let y = 0; y < size; y++) {
        const v = (y + 0.5) / size;
        for (let x = 0; x < size; x++) {
          const u = (x + 0.5) / size;
          const i = y * size + x;
          const n1 = pfbm(u, v, 5, 5, 3);
          const n2 = pfbm(u, v, 36, 36, 2);
          heightData[i] = n1 * 0.55 + n2 * 0.45;
          const scuff = pfbm(u, v, 3, 3, 2);
          const mul = (0.78 + n1 * 0.34) * (0.88 + n2 * 0.24) * (0.90 + scuff * 0.2);
          const o = i * 4;
          colorData[o] = Math.round(clamp01(base[0] * mul) * 255);
          colorData[o + 1] = Math.round(clamp01(base[1] * mul) * 255);
          colorData[o + 2] = Math.round(clamp01(base[2] * mul) * 255);
          colorData[o + 3] = 255;
        }
      }
      break;
    }
    case 'hair': {
      normalStrength = 4;
      heightData = new Float32Array(size * size);
      for (let y = 0; y < size; y++) {
        const v = (y + 0.5) / size;
        for (let x = 0; x < size; x++) {
          const u = (x + 0.5) / size;
          const i = y * size + x;
          const strand = pfbm(u, v, 64, 3, 2) * 0.65 + pfbm(u, v, 28, 7, 2) * 0.35;
          heightData[i] = strand;
          // 发丝高光与深浅交替
          const fiber = Math.pow(clamp01(strand * 1.3 - 0.15), 1.4);
          const clump = pfbm(u, v, 12, 2, 2);
          const mul = (0.58 + fiber * 0.85) * (0.78 + clump * 0.45);
          const o = i * 4;
          const contrast = value.strandContrast ?? 1;
          colorData[o] = Math.round(clamp01(mix(base[0], base[0] * mul + fiber * 0.025, contrast)) * 255);
          colorData[o + 1] = Math.round(clamp01(mix(base[1], base[1] * mul + fiber * 0.018, contrast)) * 255);
          colorData[o + 2] = Math.round(clamp01(mix(base[2], base[2] * mul + fiber * 0.012, contrast)) * 255);
          colorData[o + 3] = 255;
        }
      }
      break;
    }
    case 'pegboard': {
      const p = value.pegboard as { bg: string; dot: string; cell: number; radius: number };
      const bg = hexLinear(p.bg), dc = hexLinear(p.dot);
      const cells = p.cell;
      const rn = (p.radius * size) / 256;
      const step = size / cells;
      for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
          const cx = (Math.floor(x / step) + 0.5) * step;
          const cy = (Math.floor(y / step) + 0.5) * step;
          const inDot = Math.hypot(x - cx, y - cy) <= rn;
          const n = 0.94 + hash2(x, y, 17) * 0.12;
          setPx(x, y, inDot ? dc : [bg[0] * n, bg[1] * n, bg[2] * n]);
        }
      }
      break;
    }
    case 'board': {
      const b = value.board as {
        aspect: number;
        bg: string;
        border?: string;
        borderWidth?: number;
        grain?: number;
        rules?: { v: number; color: string; width: number }[];
        lines?: { key?: string; text?: string; v: number; h: number; color: string; bold?: boolean }[];
      };
      const aspect = b.aspect || 1;
      const bg = hexLinear(b.bg);
      const grain = b.grain ?? 0;
      for (let y = 0; y < size; y++) {
        const v = (y + 0.5) / size;
        for (let x = 0; x < size; x++) {
          const u = (x + 0.5) / size;
          const streak = pfbm(u, v, 5, 96, 2) - 0.5;
          const fleck = hash2(x, y, 29) - 0.5;
          const mod = 1 + grain * (streak * 0.55 + fleck * 0.16);
          setPx(x, y, [bg[0] * mod, bg[1] * mod, bg[2] * mod]);
        }
      }
      const bw = b.borderWidth ?? 0;
      if (b.border && bw > 0) {
        const bc = hexLinear(b.border);
        const bu = bw / aspect;
        fillRect(0, 0, 1, bw, bc);
        fillRect(0, 1 - bw, 1, 1, bc);
        fillRect(0, 0, bu, 1, bc);
        fillRect(1 - bu, 0, 1, 1, bc);
      }
      for (const rule of b.rules ?? []) {
        const rc = hexLinear(rule.color);
        fillRect(0, rule.v - rule.width / 2, 1, rule.v + rule.width / 2, rc, 0.9);
      }
      for (const line of b.lines ?? []) {
        const text = ((line.key ? t(line.key) : line.text) ?? '').toUpperCase();
        if (!text) continue;
        const h = line.h;
        const col = hexLinear(line.color);
        const total = signTextWidth(text, h, aspect);
        const colW = h / 7 / aspect;
        const rowH = h / 7;
        const advance = (h * 6) / 7 / aspect;
        const u0 = 0.5 - total / 2;
        const vTop = line.v - h / 2;
        const boldX = line.bold ? colW * 0.55 : 0;
        const boldY = line.bold ? rowH * 0.26 : 0;
        for (let i = 0; i < text.length; i++) {
          const glyph = SIGN_FONT[text[i]!];
          if (!glyph) continue;
          for (let row = 0; row < 7; row++) {
            const bits = glyph[row]!;
            for (let c = 0; c < 5; c++) {
              if (bits[c] !== '1') continue;
              const pu0 = u0 + i * advance + c * colW - boldX * 0.5;
              const pv0 = vTop + row * rowH - boldY * 0.5;
              const pu1 = pu0 + colW * 1.04 + boldX;
              const pv1 = pv0 + rowH * 1.04 + boldY;
              // 轻微画笔纹理：像素块之间保留极小的颗粒调制
              fillRect(pu0, pv0, pu1, pv1, col, 0.96 + 0.08 * ((i * 7 + row * 3 + c) % 5) / 5);
            }
          }
        }
      }
      break;
    }
    case 'grass_blade': {
      const rnd = seeded(0x51a55);
      const c0 = hexLinear('#364725'), c1 = hexLinear('#6c8546'), c2 = hexLinear('#a9b56e');
      const S = size / 128;
      for (let i = 0; i < 42; i++) {
        const bx = (0.12 + rnd() * 0.76) * size;
        const bh = (0.48 + rnd() * 0.48) * size;
        const lean = (rnd() - 0.5) * 44 * S;
        const lw = (2.4 + rnd() * 1.8) * S;
        const ctrlX = bx + lean * 0.35, ctrlY = size - bh * 0.55;
        const endX = bx + lean, endY = size - bh;
        // 密集采样保证草叶是连续色带（原稀疏采样在缩小时会碎成点阵并被 mip 吃掉）
        const steps = 160;
        for (let k = 0; k <= steps; k++) {
          const t = k / steps, mt = 1 - t;
          const x = mt * mt * bx + 2 * mt * t * ctrlX + t * t * endX;
          const y = mt * mt * size + 2 * mt * t * ctrlY + t * t * endY;
          const col = t < 0.55 ? mix3(c0, c1, t / 0.55) : mix3(c1, c2, (t - 0.55) / 0.45);
          stampDisc(x, y, lw * 0.5, col);
        }
      }
      break;
    }
    case 'pine_branch': {
      const rnd = seeded(0x91a3);
      const S = size / 256;
      const cx = size / 2, cy = size / 2;
      const branchCol = hexLinear('#3b2b1e');
      for (let b = 0; b < 7; b++) {
        const a = (b / 7) * Math.PI * 2 + 0.2;
        stampLine(cx, cy, cx + Math.cos(a) * 96 * S, cy + Math.sin(a) * 96 * S, 5 * S, branchCol);
      }
      for (let i = 0; i < 650; i++) {
        const a = rnd() * Math.PI * 2;
        const r = Math.sqrt(rnd()) * 114 * S;
        const x = cx + Math.cos(a) * r, y = cy + Math.sin(a) * r;
        const na = a + (rnd() - 0.5) * 1.4;
        const shade = 0.55 + (r / (114 * S)) * 0.45;
        const gRaw = 58 + rnd() * 24;
        const col: [number, number, number] = [
          (28 / 255) ** 2.2 * shade,
          (gRaw / 255) ** 2.2 * shade,
          (32 / 255) ** 2.2 * shade,
        ];
        stampLine(x, y, x + Math.cos(na) * 16 * S, y + Math.sin(na) * 16 * S, 2.4 * S, col);
      }
      break;
    }
    case 'fern_shrub': {
      const S = size / 128;
      const w = size, h = size;
      const stemCol = hexLinear('#384b26');
      const dark = hexLinear('#3d572a'), light = hexLinear('#637d41');
      for (let s = 0; s < 5; s++) {
        const bx = w * 0.5, by = h * 0.96;
        const tx = w * (0.14 + s * 0.18), ty = h * (0.14 + Math.abs(s - 2) * 0.1);
        const ctrlX = (bx + tx) / 2, ctrlY = h * 0.48;
        const steps = 120;
        for (let k = 0; k <= steps; k++) {
          const t = k / steps, mt = 1 - t;
          stampDisc(mt * mt * bx + 2 * mt * t * ctrlX + t * t * tx, mt * mt * by + 2 * mt * t * ctrlY + t * t * ty, 1.5 * S, stemCol);
        }
        for (let k = 1; k <= 6; k++) {
          const t = k / 7, mt = 1 - t;
          const lx = mt * mt * bx + 2 * mt * t * ctrlX + t * t * tx;
          const ly = mt * mt * by + 2 * mt * t * ctrlY + t * t * ty;
          const col = k > 4 ? light : dark;
          stampEllipse(lx - 6 * S, ly, 7 * S, 3.2 * S, col, -0.4);
          stampEllipse(lx + 6 * S, ly, 7 * S, 3.2 * S, col, 0.4);
        }
      }
      break;
    }
    case 'skin':
    default: {
      normalStrength = 2;
      heightData = new Float32Array(size * size);
      for (let y = 0; y < size; y++) {
        const v = (y + 0.5) / size;
        for (let x = 0; x < size; x++) {
          const u = (x + 0.5) / size;
          const i = y * size + x;
          const mottle = pfbm(u, v, 6, 6, 3) - 0.5;
          const pores = pfbm(u, v, 64, 64, 2) - 0.5;
          heightData[i] = pores + 0.5;
          const blood = pfbm(u, v, 3, 3, 2) - 0.5;
          const mul = 1 + mottle * 0.12 + pores * 0.05;
          const o = i * 4;
          colorData[o] = Math.round(clamp01((base[0] * mul + blood * 0.045)) * 255);
          colorData[o + 1] = Math.round(clamp01((base[1] * mul - blood * 0.01)) * 255);
          colorData[o + 2] = Math.round(clamp01((base[2] * mul - blood * 0.02)) * 255);
          colorData[o + 3] = 255;
        }
      }
      break;
    }
  }

  let normalData: Uint8Array | null = null;
  if (heightData && normalStrength > 0) {
    normalData = new Uint8Array(size * size * 4);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const i = y * size + x;
        const hx0 = heightData[y * size + ((x - 1 + size) % size)]!;
        const hx1 = heightData[y * size + ((x + 1) % size)]!;
        const hy0 = heightData[((y - 1 + size) % size) * size + x]!;
        const hy1 = heightData[((y + 1) % size) * size + x]!;
        const dx = (hx1 - hx0) * normalStrength;
        const dy = (hy1 - hy0) * normalStrength;
        const len = Math.hypot(dx, dy, 1);
        const o = i * 4;
        normalData[o] = Math.round(clamp01(-dx / len * 0.5 + 0.5) * 255);
        normalData[o + 1] = Math.round(clamp01(-dy / len * 0.5 + 0.5) * 255);
        normalData[o + 2] = Math.round(clamp01(1 / len * 0.5 + 0.5) * 255);
        normalData[o + 3] = 255;
      }
    }
  }
  // alpha 镂空贴图（草/松枝/蕨）做 RGB 外扩（alpha 仍为 0）：
  // 线性过滤与 mip 平均时不会把透明黑混进叶缘，避免远看发黑/发灰掉色。
  if (pattern === 'grass_blade' || pattern === 'pine_branch' || pattern === 'fern_shrub') {
    const filled = new Uint8Array(size * size);
    for (let i = 0; i < filled.length; i++) {
      if (colorData[i * 4 + 3]! > 0) filled[i] = 1;
    }
    for (let pass = 0; pass < 4; pass++) {
      const next = filled.slice();
      let changed = false;
      for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
        const i = y * size + x;
        if (filled[i]) continue;
        let sr = 0, sg = 0, sb = 0, cnt = 0;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= size || ny >= size) continue;
          const ni = ny * size + nx;
          if (!filled[ni]) continue;
          sr += colorData[ni * 4]!; sg += colorData[ni * 4 + 1]!; sb += colorData[ni * 4 + 2]!; cnt++;
        }
        if (cnt > 0) {
          const o = i * 4;
          colorData[o] = Math.round(sr / cnt);
          colorData[o + 1] = Math.round(sg / cnt);
          colorData[o + 2] = Math.round(sb / cnt);
          next[i] = 1;
          changed = true;
        }
      }
      filled.set(next);
      if (!changed) break;
    }
  }
  return { color: colorData, normal: normalData };
}

const srgbToLinearChannel = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);

/**
 * 3d.html `groundDiffuse`：512 可平铺地面微细节漫反射贴图
 * （浅灰底 + 180 个径向斑块 + 9500 条短草丝 + 3200 颗 2×2 砂砾）。
 * 绘制过程在 sRGB 空间模拟 Canvas2D，输出转换为 linear（贴图 colorSpace=linear）。
 */
function cookGroundDiffuse(size: number): Uint8Array {
  const rnd = seeded(0x9e3779b1);
  const buf = new Float32Array(size * size * 3);
  for (let i = 0; i < size * size; i++) {
    buf[i * 3] = 214 / 255; buf[i * 3 + 1] = 214 / 255; buf[i * 3 + 2] = 208 / 255;
  }
  const over = (idx: number, r: number, g: number, b: number, a: number) => {
    const o = idx * 3, ia = 1 - a;
    buf[o] = buf[o]! * ia + r * a;
    buf[o + 1] = buf[o + 1]! * ia + g * a;
    buf[o + 2] = buf[o + 2]! * ia + b * a;
  };
  // 180 个径向渐变斑块
  for (let i = 0; i < 180; i++) {
    const rx = rnd() * size, ry = rnd() * size, rad = 14 + rnd() * 34;
    const warm = rnd() > 0.5;
    const cr = warm ? 135 / 255 : 232 / 255;
    const cg = warm ? 142 / 255 : 228 / 255;
    const cb = warm ? 122 / 255 : 212 / 255;
    const peak = warm ? 0.22 : 0.18;
    const x0 = Math.max(0, Math.floor(rx - rad)), x1 = Math.min(size - 1, Math.ceil(rx + rad));
    const y0 = Math.max(0, Math.floor(ry - rad)), y1 = Math.min(size - 1, Math.ceil(ry + rad));
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const d = Math.hypot(x - rx, y - ry);
      if (d >= rad) continue;
      over(y * size + x, cr, cg, cb, peak * (1 - d / rad));
    }
  }
  // 9500 条短草丝（lineWidth 1.1, rgba(v-8,v,v-16,0.36)）
  const stroke = (x0: number, y0: number, x1: number, y1: number, halfW: number, r: number, g: number, b: number, a: number) => {
    const minX = Math.max(0, Math.floor(Math.min(x0, x1) - halfW - 1));
    const maxX = Math.min(size - 1, Math.ceil(Math.max(x0, x1) + halfW + 1));
    const minY = Math.max(0, Math.floor(Math.min(y0, y1) - halfW - 1));
    const maxY = Math.min(size - 1, Math.ceil(Math.max(y0, y1) + halfW + 1));
    const dx = x1 - x0, dy = y1 - y0, l2 = dx * dx + dy * dy || 1;
    for (let y = minY; y <= maxY; y++) for (let x = minX; x <= maxX; x++) {
      const t = Math.max(0, Math.min(1, ((x - x0) * dx + (y - y0) * dy) / l2));
      const d = Math.hypot(x - (x0 + t * dx), y - (y0 + t * dy));
      const cov = Math.max(0, Math.min(1, halfW + 0.5 - d));
      if (cov > 0) over(y * size + x, r, g, b, a * cov);
    }
  };
  for (let i = 0; i < 9500; i++) {
    const x = rnd() * size, y = rnd() * size;
    const len = 3 + rnd() * 5, ang = rnd() * Math.PI * 2;
    const v = 145 + Math.floor(rnd() * 88);
    stroke(x, y, x + Math.cos(ang) * len, y + Math.sin(ang) * len, 0.55, (v - 8) / 255, v / 255, (v - 16) / 255, 0.36);
  }
  // 3200 颗 2×2 砂砾
  for (let i = 0; i < 3200; i++) {
    const v = 120 + Math.floor(rnd() * 95);
    const x = Math.floor(rnd() * size), y = Math.floor(rnd() * size);
    for (let dy = 0; dy < 2; dy++) for (let dx = 0; dx < 2; dx++) {
      const xi = x + dx, yi = y + dy;
      if (xi >= size || yi >= size) continue;
      over(yi * size + xi, v / 255, (v - 3) / 255, (v - 8) / 255, 0.32);
    }
  }
  const out = new Uint8Array(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    out[i * 4] = Math.round(clamp01(srgbToLinearChannel(buf[i * 3]!)) * 255);
    out[i * 4 + 1] = Math.round(clamp01(srgbToLinearChannel(buf[i * 3 + 1]!)) * 255);
    out[i * 4 + 2] = Math.round(clamp01(srgbToLinearChannel(buf[i * 3 + 2]!)) * 255);
    out[i * 4 + 3] = 255;
  }
  return out;
}

/** 3d.html `groundBump`：512 地面微凹凸灰度贴图（#808080 底 + 18000 个 2×2 灰度颗粒）。 */
function cookGroundBump(size: number): Uint8Array {
  const rnd = seeded(0x7f4a7c15);
  const out = new Uint8Array(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    out[i * 4] = 128; out[i * 4 + 1] = 128; out[i * 4 + 2] = 128; out[i * 4 + 3] = 255;
  }
  for (let i = 0; i < 18000; i++) {
    const v = 55 + Math.floor(rnd() * 145);
    const x = Math.floor(rnd() * size), y = Math.floor(rnd() * size);
    for (let dy = 0; dy < 2; dy++) for (let dx = 0; dx < 2; dx++) {
      const xi = x + dx, yi = y + dy;
      if (xi >= size || yi >= size) continue;
      const o = (yi * size + xi) * 4;
      out[o] = v; out[o + 1] = v; out[o + 2] = v;
    }
  }
  return out;
}

export function referenceMaterials(): Record<string, MaterialAsset | TextureAsset> {
  const out: Record<string, MaterialAsset | TextureAsset> = {};
  const size = cfg.texture_size;
  const hash = (x: number, y: number) => {
    let n = Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ cfg.seed;
    n = Math.imul(n ^ (n >>> 13), 1274126177);
    return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
  };
  const noise = (x: number, y: number, period: number) => {
    const a = Math.floor(x), b = Math.floor(y), f = x - a, g = y - b;
    const u = f * f * (3 - 2 * f), v = g * g * (3 - 2 * g);
    const h = (i: number, j: number) => hash((i % period + period) % period, (j % period + period) % period);
    return (h(a, b) * (1 - u) + h(a + 1, b) * u) * (1 - v) + (h(a, b + 1) * (1 - u) + h(a + 1, b + 1) * u) * v;
  };
  const rockHeight = (x: number, y: number) => {
    let value = 0, weight = 0;
    for (let o = 0; o < 5; o++) { const period = 4 * 2 ** o, a = 1 / 2 ** o; value += (noise(x / size * period, y / size * period, period) * 2 - 1) * a; weight += a; }
    return value / weight;
  };
  const normals = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const dx = (rockHeight(x + 1, y) - rockHeight(x - 1, y)) * cfg.terrain.normal_strength;
    const dy = (rockHeight(x, y + 1) - rockHeight(x, y - 1)) * cfg.terrain.normal_strength;
    const len = Math.hypot(dx, dy, 1), i = (y * size + x) * 4;
    normals[i] = Math.round((-.5 * dx / len + .5) * 255); normals[i + 1] = Math.round((-.5 * dy / len + .5) * 255); normals[i + 2] = Math.round((.5 / len + .5) * 255); normals[i + 3] = 255;
  }
  out['texture/reference/rock_normal'] = { kind: 'texture', shape: { viewDimension: '2d', extent: { width: size, height: size } }, format: 'rgba8unorm', colorSpace: 'linear', mips: { kind: 'generate' }, data: normals };

  for (const [key, value] of Object.entries(cfg.materials) as [string, PatternValue][]) {
    const alpha = typeof value.opacity === 'number' ? value.opacity : 1;
    const transparent = alpha < 1;
    const renderState: Record<string, unknown> = transparent
      ? {
          cullMode: 'none',
          depthWriteEnabled: false,
          blend: {
            color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
            alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
          },
        }
      : { cullMode: 'none' };
    const baseRGBA: [number, number, number, number] = [1, 1, 1, alpha];
    if (value.pattern?.startsWith('fbb_')) {
      const fbb = buildFishBuyerPatternMaterial(key, value);
      out[`texture/reference/${key}`] = fbb.texture;
      if (fbb.bump) out[`texture/reference/${key}_bump`] = fbb.bump;
      out[`material/reference/${key}`] = fbb.material;
      continue;
    }
    if (value.pattern) {
      // 与参考 3d.html 的贴图分辨率一致：松枝 256、草叶 128、蕨类 128（其余图案 512）。
      const psize = value.textureSize ?? (value.pattern === 'pine_branch' ? 256 : value.pattern === 'grass_blade' || value.pattern === 'fern_shrub' ? 128 : 512);
      const { color: patternColor, normal: patternNormal } = cookPattern(value, psize);
      out[`texture/reference/${key}`] = {
        kind: 'texture',
        shape: { viewDimension: '2d', extent: { width: psize, height: psize } },
        format: 'rgba8unorm', colorSpace: 'linear', mips: { kind: 'generate' }, data: patternColor,
      };
      if (patternNormal) {
        out[`texture/reference/${key}_normal`] = {
          kind: 'texture',
          shape: { viewDimension: '2d', extent: { width: psize, height: psize } },
          format: 'rgba8unorm', colorSpace: 'linear', mips: { kind: 'generate' }, data: patternNormal,
        };
      }
      out[`material/reference/${key}`] = Materials.standard({
        baseColor: baseRGBA,
        baseColorTexture: { texture: guidText(assetGuid(PACKAGE_IDS.materials, `texture/reference/${key}`)) },
        roughness: value.roughness,
        metallic: value.metallic,
        ...(typeof value.alphaCutoff === 'number' ? { alphaCutoff: value.alphaCutoff } : {}),
        // 关键：镂空材质裁切后的片元仍带着贴图的半透明 alpha（双线性/mip 过滤会把硬边变成 0~1），
        // 若不强制输出 alpha=1，画布按预乘 alpha 与浏览器白色底合成，会在所有叶缘出现“白色虚线/下雪”。
        ...(typeof value.alphaCutoff === 'number' && !transparent ? { alphaMode: 'opaque' as const } : {}),
        renderState: renderState as never,
        ...(patternNormal
          ? {
              normalTexture: { texture: guidText(assetGuid(PACKAGE_IDS.materials, `texture/reference/${key}_normal`)) },
              normalScale: [value.normalScale ?? 1, value.normalScale ?? 1] as [number, number],
            }
          : {}),
        ...(value.emissive
          ? { emissive: value.emissive as [number, number, number], emissiveIntensity: value.emissiveIntensity ?? 1 }
          : {}),
      });
      continue;
    }
    const rng = seeded(cfg.seed), data = new Uint8Array(size * size * 4);
    const grainValue = value.grain ?? 0.08;
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
      const grain = key.startsWith('wood') || key === 'bark' ? (noise(x / size * 64, y / size * 4, 64) * 2 - 1) * .7 + (rng() - .5) * .3 : (rng() - .5) * 2;
      const n = 1 + (key === 'rock' ? rockHeight(x, y) : grain) * grainValue;
      for (let c = 0; c < 3; c++) data[(y * size + x) * 4 + c] = Math.round(Math.min(1, Math.max(0, value.color[c]! * n)) * 255);
      data[(y * size + x) * 4 + 3] = 255;
    }
    out[`texture/reference/${key}`] = { kind: 'texture', shape: { viewDimension: '2d', extent: { width: size, height: size } }, format: 'rgba8unorm', colorSpace: 'linear', mips: { kind: 'generate' }, data };
    out[`material/reference/${key}`] = Materials.standard({
      baseColor: baseRGBA, baseColorTexture: { texture: guidText(assetGuid(PACKAGE_IDS.materials, `texture/reference/${key}`)) },
      roughness: value.roughness, metallic: value.metallic,
      ...(typeof value.alphaCutoff === 'number' ? { alphaCutoff: value.alphaCutoff } : {}),
      renderState: renderState as never,
      ...(key === 'rock' ? { normalTexture: { texture: guidText(assetGuid(PACKAGE_IDS.materials, 'texture/reference/rock_normal')) }, normalScale: [1, 1] as [number, number] } : {}),
      ...(value.emissive ? { emissive: value.emissive as [number, number, number], emissiveIntensity: value.emissiveIntensity ?? 1 } : {}),
    });
  }

  const { roughness: sandRoughness, ...sand } = cfg.terrain.sandDetail;
  const { roughness: landRoughness, ...land } = cfg.terrain.landDetail;
  for (const key of ['sand', 'grass', 'grass_alt', 'rock']) out[`material/reference/${key}`] = Materials.standard({
    surfaceModule: 'sea_finishing::coastal_sand',
    parameters: [
      { name: 'color', type: 'vec3' },
      ...Object.keys(sand).filter(name => name !== 'color').map(name => ({ name, type: 'f32' as const })),
      { name: 'sandRoughness', type: 'f32' },
      { name: 'grassColor', type: 'vec3' }, { name: 'mossColor', type: 'vec3' },
      { name: 'rockColor', type: 'vec3' }, { name: 'soilColor', type: 'vec3' },
      { name: 'rockSlopeRange', type: 'vec2' }, { name: 'shoreHeightRange', type: 'vec2' },
      ...['noiseScale', 'detailScale', 'colorVariation', 'landRoughness', 'shoreNoiseScale', 'shoreNoiseAmplitude'].map(name => ({ name, type: 'f32' as const })),
    ],
    values: { ...sand, ...land, color: sand.color as [number, number, number], sandRoughness, grassColor: land.grassColor as [number, number, number], mossColor: land.mossColor as [number, number, number], rockColor: land.rockColor as [number, number, number], soilColor: land.soilColor as [number, number, number], rockSlopeRange: land.rockSlopeRange as [number, number], shoreHeightRange: land.shoreHeightRange as [number, number], landRoughness },
    colorSpace: 'linear', renderState: { cullMode: 'none' },
  });
  const { foliageScale, foliageContrast, foliageNormalStrength } = cfg.vegetation;
  // 3d.html 地形：标准 PBR + 逐顶点调色板（网格 color 属性）+ 512 地面微细节贴图与凹凸。
  const groundCfg = (cfg.terrain as typeof cfg.terrain & {
    ground?: { roughness?: number; metallic?: number; bump_scale?: number };
  }).ground;
  const groundTex = 512;
  out['texture/reference/ground'] = {
    kind: 'texture',
    shape: { viewDimension: '2d', extent: { width: groundTex, height: groundTex } },
    format: 'rgba8unorm', colorSpace: 'linear', mips: { kind: 'generate' }, data: cookGroundDiffuse(groundTex),
  };
  out['texture/reference/ground_bump'] = {
    kind: 'texture',
    shape: { viewDimension: '2d', extent: { width: groundTex, height: groundTex } },
    format: 'rgba8unorm', colorSpace: 'linear', mips: { kind: 'generate' }, data: cookGroundBump(groundTex),
  };
  out['material/reference/ground'] = Materials.standard({
    baseColor: [1, 1, 1, 1],
    baseColorTexture: { texture: guidText(assetGuid(PACKAGE_IDS.materials, 'texture/reference/ground')) },
    bumpTexture: { texture: guidText(assetGuid(PACKAGE_IDS.materials, 'texture/reference/ground_bump')) },
    bumpScale: groundCfg?.bump_scale ?? 0.14,
    roughness: groundCfg?.roughness ?? 0.94,
    metallic: groundCfg?.metallic ?? 0.02,
  });
  for (const key of ['leaf', 'leaf_light', 'leaf_dark'] as const) out[`material/reference/${key}`] = Materials.standard({
    surfaceModule: 'sea_finishing::coastal_foliage',
    parameters: [{ name: 'leafColor', type: 'vec3' }, ...['foliageScale', 'foliageContrast', 'foliageNormalStrength', 'leafRoughness'].map(name => ({ name, type: 'f32' as const }))],
    values: { leafColor: cfg.materials[key].color as [number, number, number], leafRoughness: cfg.materials[key].roughness, foliageScale, foliageContrast, foliageNormalStrength },
    colorSpace: 'linear', renderState: { cullMode: 'none' },
  });
  return out;
}
