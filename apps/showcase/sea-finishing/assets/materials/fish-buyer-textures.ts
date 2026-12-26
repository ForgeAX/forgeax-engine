import { Materials } from '@forgeax/engine/render';
import type { MaterialAsset, TextureAsset } from '@forgeax/engine/types';
import { assetGuid, guidText } from '../shared/asset-refs.ts';
import { PACKAGE_IDS } from '../shared/package-ids.ts';
import { t } from '../shared/i18n.ts';
import { strokeGlyph, strokeTextWidth } from '../shared/sign-stroke-font.ts';

/**
 * 《鲜鱼回收店（FISH BUYER）》程序化贴图与材质（逐段移植自 F:/download/fish_buyer_3d.html）。
 * 颜色在 sRGB 空间按 Canvas2D 语义绘制后转为 linear RGBA 输出（贴图 colorSpace=linear）。
 */

export type FbbPatternValue = {
  readonly color: number[];
  readonly roughness: number;
  readonly metallic: number;
  readonly opacity?: number;
  readonly pattern?: string;
  readonly bumpScale?: number;
  readonly emissive?: number[];
  readonly emissiveIntensity?: number;
  readonly [key: string]: unknown;
};

type RGB = readonly [number, number, number];

const clamp01 = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x);
const srgbToLinear = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);

/** 确定性 PRNG（替代源码里的 Math.random，保证每次构建贴图一致）。 */
function rngFrom(seed: number): () => number {
  let s = seed | 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function rgb(hex: string | number): RGB {
  const n = typeof hex === 'number' ? hex : parseInt(hex.replace('#', ''), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

class CanvasBuf {
  readonly r: Float32Array;
  readonly g: Float32Array;
  readonly b: Float32Array;
  constructor(readonly w: number, readonly h: number, fill: RGB = [0, 0, 0]) {
    const n = w * h;
    this.r = new Float32Array(n).fill(fill[0]);
    this.g = new Float32Array(n).fill(fill[1]);
    this.b = new Float32Array(n).fill(fill[2]);
  }
  private over(i: number, c: RGB, a: number): void {
    if (a <= 0) return;
    const ia = 1 - a;
    this.r[i] = this.r[i]! * ia + c[0] * a;
    this.g[i] = this.g[i]! * ia + c[1] * a;
    this.b[i] = this.b[i]! * ia + c[2] * a;
  }
  fillRect(x: number, y: number, w: number, h: number, c: RGB, alpha = 1): void {
    const x0 = Math.max(0, Math.floor(x)), y0 = Math.max(0, Math.floor(y));
    const x1 = Math.min(this.w, Math.ceil(x + w)), y1 = Math.min(this.h, Math.ceil(y + h));
    for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++) this.over(yy * this.w + xx, c, alpha);
  }
  strokeLine(x0: number, y0: number, x1: number, y1: number, width: number, c: RGB, alpha = 1): void {
    const half = width * 0.5;
    const minX = Math.max(0, Math.floor(Math.min(x0, x1) - half - 1));
    const maxX = Math.min(this.w - 1, Math.ceil(Math.max(x0, x1) + half + 1));
    const minY = Math.max(0, Math.floor(Math.min(y0, y1) - half - 1));
    const maxY = Math.min(this.h - 1, Math.ceil(Math.max(y0, y1) + half + 1));
    const dx = x1 - x0, dy = y1 - y0, l2 = dx * dx + dy * dy || 1e-9;
    for (let y = minY; y <= maxY; y++) for (let x = minX; x <= maxX; x++) {
      const t = Math.max(0, Math.min(1, ((x - x0) * dx + (y - y0) * dy) / l2));
      const d = Math.hypot(x - (x0 + t * dx), y - (y0 + t * dy));
      const cov = Math.max(0, Math.min(1, half + 0.5 - d));
      if (cov > 0) this.over(y * this.w + x, c, alpha * cov);
    }
  }
  fillCircle(cx: number, cy: number, radius: number, c: RGB, alpha = 1): void {
    const x0 = Math.max(0, Math.floor(cx - radius - 1)), x1 = Math.min(this.w - 1, Math.ceil(cx + radius + 1));
    const y0 = Math.max(0, Math.floor(cy - radius - 1)), y1 = Math.min(this.h - 1, Math.ceil(cy + radius + 1));
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const d = Math.hypot(x - cx, y - cy);
      const cov = Math.max(0, Math.min(1, radius + 0.5 - d));
      if (cov > 0) this.over(y * this.w + x, c, alpha * cov);
    }
  }
  strokeCircle(cx: number, cy: number, radius: number, width: number, c: RGB, alpha = 1): void {
    const outer = radius + width * 0.5 + 1;
    const x0 = Math.max(0, Math.floor(cx - outer)), x1 = Math.min(this.w - 1, Math.ceil(cx + outer));
    const y0 = Math.max(0, Math.floor(cy - outer)), y1 = Math.min(this.h - 1, Math.ceil(cy + outer));
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const d = Math.abs(Math.hypot(x - cx, y - cy) - radius);
      const cov = Math.max(0, Math.min(1, width * 0.5 + 0.5 - d));
      if (cov > 0) this.over(y * this.w + x, c, alpha * cov);
    }
  }
  /** 径向渐变填充矩形（center→edge 线性插值 centerColor(a)→edgeColor(a)）。 */
  radialBlob(cx: number, cy: number, rx: number, ry: number, rad: number,
    centerColor: RGB, centerAlpha: number, edgeColor: RGB, edgeAlpha: number): void {
    const x0 = Math.max(0, Math.floor(cx - rad)), x1 = Math.min(this.w - 1, Math.ceil(cx + rad));
    const y0 = Math.max(0, Math.floor(cy - rad)), y1 = Math.min(this.h - 1, Math.ceil(cy + rad));
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const d = Math.hypot(x - cx, y - cy);
      if (d >= rad) continue;
      const k = clamp01(d / rad);
      const c: RGB = [
        centerColor[0] + (edgeColor[0] - centerColor[0]) * k,
        centerColor[1] + (edgeColor[1] - centerColor[1]) * k,
        centerColor[2] + (edgeColor[2] - centerColor[2]) * k,
      ];
      this.over(y * this.w + x, c, centerAlpha + (edgeAlpha - centerAlpha) * k);
    }
  }
  /** 逐列多色标线性渐变填充矩形（对应 Canvas 线性渐变）。 */
  gradientRect(x: number, y: number, w: number, h: number, stops: readonly (readonly [number, RGB, number])[]): void {
    const x0 = Math.max(0, Math.floor(x)), x1 = Math.min(this.w, Math.ceil(x + w));
    const y0 = Math.max(0, Math.floor(y)), y1 = Math.min(this.h, Math.ceil(y + h));
    for (let xx = x0; xx < x1; xx++) {
      const u = clamp01((xx + 0.5 - x) / Math.max(1, w));
      let c: RGB = stops[0]![1], a = stops[0]![2];
      for (let s = 0; s < stops.length - 1; s++) {
        const s0 = stops[s]!, s1 = stops[s + 1]!;
        if (u >= s0[0] && u <= s1[0]) {
          const k = (u - s0[0]) / Math.max(1e-6, s1[0] - s0[0]);
          c = [s0[1][0] + (s1[1][0] - s0[1][0]) * k, s0[1][1] + (s1[1][1] - s0[1][1]) * k, s0[1][2] + (s1[1][2] - s0[1][2]) * k];
          a = s0[2] + (s1[2] - s0[2]) * k;
          break;
        }
        if (u > s1[0]) { c = s1[1]; a = s1[2]; }
      }
      for (let yy = y0; yy < y1; yy++) this.over(yy * this.w + xx, c, a);
    }
  }
  toLinearRGBA(): Uint8Array {
    const out = new Uint8Array(this.w * this.h * 4);
    for (let i = 0; i < this.w * this.h; i++) {
      out[i * 4] = Math.round(clamp01(srgbToLinear(clamp01(this.r[i]!))) * 255);
      out[i * 4 + 1] = Math.round(clamp01(srgbToLinear(clamp01(this.g[i]!))) * 255);
      out[i * 4 + 2] = Math.round(clamp01(srgbToLinear(clamp01(this.b[i]!))) * 255);
      out[i * 4 + 3] = 255;
    }
    return out;
  }
  toGrayRGBA(): Uint8Array {
    const out = new Uint8Array(this.w * this.h * 4);
    for (let i = 0; i < this.w * this.h; i++) {
      const v = Math.round(clamp01(clamp01(this.r[i]!) * 0.3 + clamp01(this.g[i]!) * 0.59 + clamp01(this.b[i]!) * 0.11) * 255);
      out[i * 4] = v; out[i * 4 + 1] = v; out[i * 4 + 2] = v; out[i * 4 + 3] = 255;
    }
    return out;
  }
}

/** 描边粗体文字绘制（等价源码 drawAutoFitText，支持中文与 ASCII）。 */
function drawAutoFitText(
  buf: CanvasBuf, text: string, x: number, y: number,
  opts: { maxWidth: number; startSize: number; color: RGB; align?: 'left' | 'center' | 'right'; minSize?: number },
): void {
  const { maxWidth, startSize, color, align = 'center', minSize = 18 } = opts;
  const tracking = 0.08;
  let fontSize = startSize;
  while (fontSize > minSize && strokeTextWidth(text, fontSize, tracking) > maxWidth) fontSize -= 2;
  const width = strokeTextWidth(text, fontSize, tracking);
  let cursor = align === 'center' ? x - width / 2 : align === 'right' ? x - width : x;
  const top = y - fontSize / 2;
  const thickness = Math.max(2, fontSize * 0.105);
  for (const ch of text) {
    const glyph = strokeGlyph(ch);
    if (!glyph) { cursor += fontSize * 0.4; continue; }
    for (const poly of glyph.strokes) {
      for (let i = 0; i + 1 < poly.length; i++) {
        const a = poly[i]!, b = poly[i + 1]!;
        buf.strokeLine(
          cursor + a[0] * glyph.w * fontSize, top + a[1] * fontSize,
          cursor + b[0] * glyph.w * fontSize, top + b[1] * fontSize,
          thickness, color,
        );
      }
    }
    cursor += glyph.w * fontSize * (1 + tracking);
  }
}

function makeTexture(buf: CanvasBuf, gray = false): TextureAsset {
  return {
    kind: 'texture',
    shape: { viewDimension: '2d', extent: { width: buf.w, height: buf.h } },
    format: 'rgba8unorm',
    colorSpace: 'linear',
    mips: { kind: 'generate' },
    data: gray ? buf.toGrayRGBA() : buf.toLinearRGBA(),
  };
}

// ── 各专属贴图（与 fish_buyer_3d.html 的 Canvas 绘制代码逐项对应） ──────────

function cookSiding(): { albedo: CanvasBuf; bump: CanvasBuf } {
  const size = 512, planks = 10, rnd = rngFrom(0x51d1a);
  const a = new CanvasBuf(size, size);
  const b = new CanvasBuf(size, size, [0.5, 0.5, 0.5]);
  const ph = size / planks;
  for (let p = 0; p < planks; p++) {
    const v = (rnd() - 0.5) * 18;
    a.fillRect(0, p * ph, size, ph, [(108 + v) / 255, (98 + v * 0.9) / 255, (85 + v * 0.8) / 255]);
    for (let k = 0; k < 42; k++) {
      a.fillRect(0, p * ph + rnd() * ph, size, 1.4, [34 / 255, 26 / 255, 18 / 255], rnd() * 0.22);
    }
    a.fillRect(0, (p + 1) * ph - 3, size, 3, [18 / 255, 14 / 255, 10 / 255], 0.82);
    // bump：每块木板由 #787878 → 0.88 处 #c8c8c8 → 底边 #141414
    const y0 = Math.floor(p * ph), y1 = Math.min(size, Math.ceil((p + 1) * ph));
    for (let y = y0; y < y1; y++) {
      const t = (y - p * ph) / ph;
      const gv = t < 0.88 ? (120 + (200 - 120) * (t / 0.88)) / 255 : (200 + (20 - 200) * ((t - 0.88) / 0.12)) / 255;
      b.fillRect(0, y, size, 1, [gv, gv, gv]);
    }
  }
  // 底部潮湿压暗渐变（y 68%..100%，rgba(22,25,21) 0→0.40）
  for (let y = Math.floor(size * 0.68); y < size; y++) {
    const k = (y - size * 0.68) / (size * 0.32);
    a.fillRect(0, y, size, 1, [22 / 255, 25 / 255, 21 / 255], k * 0.40);
  }
  return { albedo: a, bump: b };
}

function cookDock(): CanvasBuf {
  const size = 512, planks = 12, rnd = rngFrom(0x51d0c);
  const a = new CanvasBuf(size, size), ph = size / planks;
  for (let p = 0; p < planks; p++) {
    const v = (rnd() - 0.5) * 18;
    a.fillRect(0, p * ph, size, ph, [(96 + v) / 255, (90 + v * 0.9) / 255, (80 + v * 0.85) / 255]);
    a.fillRect(0, (p + 1) * ph - 4, size, 4, [12 / 255, 10 / 255, 8 / 255], 0.88);
  }
  return a;
}

function cookTin(): { albedo: CanvasBuf; bump: CanvasBuf } {
  const size = 512, ribs = 22, rnd = rngFrom(0x71a);
  const a = new CanvasBuf(size, size);
  const b = new CanvasBuf(size, size);
  const rw = size / ribs;
  const g = rgb('#5a6066'), g1 = rgb('#959da4'), g2 = rgb('#7a8188'), g3 = rgb('#4a5056');
  for (let i = 0; i < ribs; i++) {
    a.gradientRect(i * rw, 0, rw, size, [[0, g, 1], [0.45, g1, 1], [0.6, g2, 1], [1, g3, 1]]);
    b.gradientRect(i * rw, 0, rw, size, [[0, [24 / 255, 24 / 255, 24 / 255], 1], [0.5, [240 / 255, 240 / 255, 240 / 255], 1], [1, [24 / 255, 24 / 255, 24 / 255], 1]]);
  }
  // 95 处锈斑（中心 rgba(136,62,30,.65) → .55 处 .35 → 边缘 0）
  const rust: RGB = [136 / 255, 62 / 255, 30 / 255];
  const rust2: RGB = [110 / 255, 50 / 255, 24 / 255];
  for (let i = 0; i < 95; i++) {
    const rx = rnd() * size, ry = rnd() * size, rad = 14 + rnd() * 42;
    const x0 = Math.max(0, Math.floor(rx - rad)), x1 = Math.min(size - 1, Math.ceil(rx + rad));
    const y0 = Math.max(0, Math.floor(ry - rad)), y1 = Math.min(size - 1, Math.ceil(ry + rad));
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const d = Math.hypot(x - rx, y - ry);
      if (d >= rad) continue;
      const k = d / rad;
      let c: RGB, al: number;
      if (k < 0.55) {
        const kk = k / 0.55;
        c = [rust[0] + (rust2[0] - rust[0]) * kk, rust[1] + (rust2[1] - rust[1]) * kk, rust[2] + (rust2[2] - rust[2]) * kk];
        al = 0.65 + (0.35 - 0.65) * kk;
      } else {
        c = rust2;
        al = 0.35 * (1 - (k - 0.55) / 0.45);
      }
      // 通过公共 alpha over 绘制到 albedo
      const idx = y * size + x;
      const ia = 1 - al;
      a.r[idx] = a.r[idx]! * ia + c[0] * al;
      a.g[idx] = a.g[idx]! * ia + c[1] * al;
      a.b[idx] = a.b[idx]! * ia + c[2] * al;
    }
  }
  return { albedo: a, bump: b };
}

function cookFlannel(): CanvasBuf {
  const size = 512, rnd = rngFrom(0xf1a);
  const a = new CanvasBuf(size, size, rgb('#5a5240'));
  void rnd;
  // 源码 256 贴图 repeat(2,2)：等价于在 512 贴图中按周期 32px 平铺 2×2 份原图
  for (let i = 0; i < size; i += 32) {
    a.fillRect(i, 0, 10, size, [32 / 255, 28 / 255, 22 / 255], 0.58);
    a.fillRect(0, i, size, 10, [32 / 255, 28 / 255, 22 / 255], 0.58);
  }
  for (let i = 16; i < size; i += 32) {
    a.fillRect(i, 0, 3, size, [176 / 255, 162 / 255, 132 / 255], 0.28);
    a.fillRect(0, i, size, 3, [176 / 255, 162 / 255, 132 / 255], 0.28);
  }
  return a;
}

function cookMainSign(): CanvasBuf {
  const w = 2048, h = 512, rnd = rngFrom(0x51a9);
  const buf = new CanvasBuf(w, h, rgb('#ddd3be'));
  const planks = 4, ph = h / planks;
  for (let i = 0; i < planks; i++) {
    const shade = i % 2 === 0 ? 4 : -4;
    buf.fillRect(0, i * ph, w, ph, [(221 + shade) / 255, (211 + shade) / 255, (190 + shade) / 255]);
    buf.fillRect(0, (i + 1) * ph - 3, w, 3, [72 / 255, 58 / 255, 42 / 255], 0.28);
  }
  for (let i = 0; i < 1800; i++) {
    buf.fillRect(rnd() * w, rnd() * h, 18 + rnd() * 44, 2, [92 / 255, 74 / 255, 54 / 255], rnd() * 0.11);
  }
  // 径向暗角：中心 (w/2,h/2)，内径 h*0.65、外径 w*0.62，0→rgba(65,50,36,.24)
  const cx = w / 2, cy = h / 2, r0 = h * 0.65, r1 = w * 0.62;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const d = Math.hypot(x - cx, y - cy);
    if (d <= r0) continue;
    const k = clamp01((d - r0) / (r1 - r0));
    const al = k * 0.24, ia = 1 - al, idx = y * w + x, c: RGB = [65 / 255, 50 / 255, 36 / 255];
    buf.r[idx] = buf.r[idx]! * ia + c[0] * al;
    buf.g[idx] = buf.g[idx]! * ia + c[1] * al;
    buf.b[idx] = buf.b[idx]! * ia + c[2] * al;
  }
  const border: RGB = rgb('#332922');
  const bw = 14;
  buf.fillRect(48, 40, w - 96, bw, border);
  buf.fillRect(48, h - 40 - bw, w - 96, bw, border);
  buf.fillRect(48, 40, bw, h - 80, border);
  buf.fillRect(w - 48 - bw, 40, bw, h - 80, border);
  // 四角锈螺栓
  for (const [bx, by] of [[82, 74], [w - 82, 74], [82, h - 74], [w - 82, h - 74]] as const) {
    buf.fillCircle(bx, by + 6, 18, [112 / 255, 54 / 255, 28 / 255], 0.45);
    buf.fillCircle(bx, by, 12, [59 / 255, 50 / 255, 43 / 255], 1);
  }
  drawAutoFitText(buf, t('harbor.fish_buyer.sign_main'), w / 2, h / 2 + 4, {
    maxWidth: w * 0.80, startSize: 156, color: [46 / 255, 33 / 255, 25 / 255], align: 'center', minSize: 60,
  });
  return buf;
}

function cookChalkboard(): CanvasBuf {
  const w = 768, h = 512;
  const buf = new CanvasBuf(w, h, rgb('#1e2422'));
  buf.fillRect(10, 10, w - 20, 16, [108 / 255, 86 / 255, 64 / 255]);
  buf.fillRect(10, h - 26, w - 20, 16, [108 / 255, 86 / 255, 64 / 255]);
  buf.fillRect(10, 10, 16, h - 20, [108 / 255, 86 / 255, 64 / 255]);
  buf.fillRect(w - 26, 10, 16, h - 20, [108 / 255, 86 / 255, 64 / 255]);
  drawAutoFitText(buf, t('harbor.fish_buyer.chalk_title'), w / 2, 78, {
    maxWidth: w * 0.84, startSize: 58, color: [242 / 255, 232 / 255, 210 / 255], align: 'center',
  });
  buf.fillRect(64, 122, w - 128, 3, [148 / 255, 163 / 255, 184 / 255]);
  const rows: readonly [string, string, RGB][] = [
    ['harbor.fish_buyer.row1_name', 'harbor.fish_buyer.row1_price', [203 / 255, 213 / 255, 225 / 255]],
    ['harbor.fish_buyer.row2_name', 'harbor.fish_buyer.row2_price', [203 / 255, 213 / 255, 225 / 255]],
    ['harbor.fish_buyer.row3_name', 'harbor.fish_buyer.row3_price', [203 / 255, 213 / 255, 225 / 255]],
    ['harbor.fish_buyer.row4_name', 'harbor.fish_buyer.row4_price', [251 / 255, 191 / 255, 36 / 255]],
  ];
  rows.forEach(([nameKey, priceKey, col], idx) => {
    const y = 195 + idx * 72;
    drawAutoFitText(buf, t(nameKey), 78, y, { maxWidth: w * 0.32, startSize: 42, color: col, align: 'left' });
    drawAutoFitText(buf, t(priceKey), w - 78, y, { maxWidth: w * 0.50, startSize: 38, color: col, align: 'right' });
  });
  return buf;
}

function cookUnloadLabel(): CanvasBuf {
  const w = 512, h = 160;
  const buf = new CanvasBuf(w, h, rgb('#2d3538'));
  const border: RGB = rgb('#948570');
  buf.fillRect(10, 10, w - 20, 8, border);
  buf.fillRect(10, h - 18, w - 20, 8, border);
  buf.fillRect(10, 10, 8, h - 20, border);
  buf.fillRect(w - 18, 10, 8, h - 20, border);
  drawAutoFitText(buf, t('harbor.fish_buyer.unload_label'), w / 2, h / 2 + 2, {
    maxWidth: w * 0.84, startSize: 48, color: [237 / 255, 230 / 255, 214 / 255], align: 'center',
  });
  return buf;
}

function cookScaleFace(): CanvasBuf {
  const size = 256;
  const buf = new CanvasBuf(size, size, rgb('#e5dfd0'));
  buf.fillCircle(128, 128, 120, [229 / 255, 223 / 255, 208 / 255]);
  buf.strokeCircle(128, 128, 120, 10, [38 / 255, 42 / 255, 46 / 255]);
  for (let i = 0; i < 12; i++) {
    const a = (i / 12) * Math.PI * 2;
    buf.strokeLine(128 + Math.cos(a) * 86, 128 + Math.sin(a) * 86, 128 + Math.cos(a) * 108, 128 + Math.sin(a) * 108, 4, [38 / 255, 42 / 255, 46 / 255]);
  }
  buf.strokeLine(128, 128, 175, 76, 6, [153 / 255, 27 / 255, 27 / 255]);
  return buf;
}

/** 构建 fbb_* 图案材质的贴图与材质（由 reference-materials 调用）。 */
export function buildFishBuyerPatternMaterial(key: string, value: FbbPatternValue): {
  texture: TextureAsset;
  bump: TextureAsset | null;
  material: MaterialAsset;
} {
  const pattern = value.pattern ?? '';
  let texture: TextureAsset;
  let bump: TextureAsset | null = null;
  switch (pattern) {
    case 'fbb_siding': {
      const c = cookSiding();
      texture = makeTexture(c.albedo);
      bump = makeTexture(c.bump, true);
      break;
    }
    case 'fbb_dock': {
      texture = makeTexture(cookDock());
      bump = makeTexture(cookSiding().bump, true);
      break;
    }
    case 'fbb_tin': {
      const c = cookTin();
      texture = makeTexture(c.albedo);
      bump = makeTexture(c.bump, true);
      break;
    }
    case 'fbb_flannel':
      texture = makeTexture(cookFlannel());
      break;
    case 'fbb_main_sign':
      texture = makeTexture(cookMainSign());
      break;
    case 'fbb_chalkboard':
      texture = makeTexture(cookChalkboard());
      break;
    case 'fbb_unload_label':
      texture = makeTexture(cookUnloadLabel());
      break;
    case 'fbb_scale_face':
      texture = makeTexture(cookScaleFace());
      break;
    default:
      throw new Error(`unknown fish-buyer pattern: ${pattern}`);
  }
  const opacity = typeof value.opacity === 'number' ? value.opacity : 1;
  const transparent = opacity < 1;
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
  const material = Materials.standard({
    baseColor: [1, 1, 1, opacity],
    baseColorTexture: { texture: guidText(assetGuid(PACKAGE_IDS.materials, `texture/reference/${key}`)) },
    ...(bump
      ? {
          bumpTexture: { texture: guidText(assetGuid(PACKAGE_IDS.materials, `texture/reference/${key}_bump`)) },
          bumpScale: value.bumpScale ?? 0.03,
        }
      : {}),
    roughness: value.roughness,
    metallic: value.metallic,
    renderState: renderState as never,
    ...(value.emissive
      ? { emissive: value.emissive as [number, number, number], emissiveIntensity: value.emissiveIntensity ?? 1 }
      : {}),
  });
  return { texture, bump, material };
}
