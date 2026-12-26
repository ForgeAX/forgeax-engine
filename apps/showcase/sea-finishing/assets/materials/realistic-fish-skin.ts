import type { TextureAsset } from '@forgeax/engine/types';
import { FISH_BODY_LEN, FISH_Z_HEAD, FISH_Z_TAIL, fishBodyProfile, fishMouthLineY } from '../geometry/fish-mesh.ts';
import type { FishMeshFamily } from '../shared/game-config.ts';

/** 和鱼网格侧面 UV 同一套范围：左尾、右头、上背、下腹。 */
export const FISH_UV = { z0: -0.68, z1: 0.96, y0: -0.52, y1: 0.58 };

export function fishSideUV(z: number, y: number): [number, number] {
  const u = (z - FISH_UV.z0) / (FISH_UV.z1 - FISH_UV.z0);
  const v = (FISH_UV.y1 - y) / (FISH_UV.y1 - FISH_UV.y0);
  return [Math.min(1, Math.max(0, u)), Math.min(1, Math.max(0, v))];
}

/** 3D 眼球与 2D 贴图瞳孔共用的精确眼位（保证 3D 眼球与虹膜/瞳孔 100% 对齐）。 */
export function fishEyeCoords(family: FishMeshFamily): { z: number; yFrac: number; r: number } {
  switch (family) {
    case 'billfish': return { z: 0.35, yFrac: 0.64, r: 0.019 };
    case 'tuna': return { z: 0.35, yFrac: 0.64, r: 0.021 };
    case 'mahi': return { z: 0.35, yFrac: 0.58, r: 0.020 };
    case 'pomfret': return { z: 0.33, yFrac: 0.56, r: 0.022 };
    case 'bream': return { z: 0.34, yFrac: 0.62, r: 0.022 };
    case 'cod': return { z: 0.35, yFrac: 0.68, r: 0.019 };
    case 'mackerel': return { z: 0.36, yFrac: 0.64, r: 0.015 };
    case 'perch': return { z: 0.35, yFrac: 0.66, r: 0.018 };
    default: return { z: 0.35, yFrac: 0.64, r: 0.018 };
  }
}

type RGB = [number, number, number];

const clamp = (n: number, a: number, b: number) => Math.max(a, Math.min(b, n));
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const smooth = (t: number) => {
  const x = clamp(t, 0, 1);
  return x * x * (3 - 2 * x);
};
const mix = (a: RGB, b: RGB, t: number): RGB => [
  lerp(a[0], b[0], t),
  lerp(a[1], b[1], t),
  lerp(a[2], b[2], t),
];
const scaleRgb = (c: RGB, k: number): RGB => [c[0] * k, c[1] * k, c[2] * k];

function hash(x: number, y: number): number {
  const n = Math.sin(x * 127.1 + y * 311.7) * 43758.5453;
  return n - Math.floor(n);
}

function valueNoise(x: number, y: number): number {
  const ix = Math.floor(x), iy = Math.floor(y);
  const fx = x - ix, fy = y - iy;
  const u = fx * fx * (3 - 2 * fx);
  const v = fy * fy * (3 - 2 * fy);
  const a = hash(ix, iy), b = hash(ix + 1, iy);
  const c = hash(ix, iy + 1), d = hash(ix + 1, iy + 1);
  return lerp(lerp(a, b, u), lerp(c, d, u), v);
}

type BodyHit = { top: number; bot: number; t: number };

function bodyAt(family: FishMeshFamily, z: number): BodyHit | null {
  if (z < FISH_Z_TAIL || z > FISH_Z_HEAD) return null;
  const t = (z - FISH_Z_TAIL) / FISH_BODY_LEN;
  const sec = fishBodyProfile(t, family);
  if (sec.topY - sec.botY < 0.01) return null;
  return { top: sec.topY, bot: sec.botY, t };
}

function finKind(family: FishMeshFamily, z: number, y: number, body: BodyHit | null): 'tail' | 'dorsal' | 'anal' | 'sail' | 'finlet' | null {
  const zTail = -0.36;
  const tailLen = family === 'billfish' || family === 'tuna' ? 0.27 : family === 'mahi' || family === 'silvery' ? 0.23 : 0.19;
  if (z <= zTail + 0.025 && z >= zTail - tailLen) {
    const tip = zTail - tailLen;
    const span = family === 'pomfret' ? 0.23 : family === 'billfish' || family === 'tuna' ? 0.27 : family === 'mackerel' ? 0.15 : 0.19;
    const u = clamp((z - tip) / (zTail - tip), 0, 1);
    const half = span * (0.22 + 0.78 * (1 - u * 0.72));
    if (Math.abs(y) < half) return 'tail';
  }
  if (family === 'billfish' && z > -0.18 && z < 0.36 && body && y > body.top && y < body.top + 0.44 * Math.sin(clamp((z + 0.18) / 0.54, 0, 1) * Math.PI)) {
    return 'sail';
  }
  if (family === 'mahi' && z > -0.16 && z < 0.40 && body && y > body.top && y < body.top + 0.22 * Math.sin(clamp((z + 0.16) / 0.56, 0, 1) * Math.PI)) {
    return 'dorsal';
  }
  if (family === 'cod') {
    for (const [a, b, h] of [[-0.04, 0.09, 0.065], [0.11, 0.23, 0.075], [0.25, 0.39, 0.095]] as const) {
      if (z > a && z < b && body && y > body.top && y < body.top + h) return 'dorsal';
    }
  } else if (family !== 'billfish' && family !== 'mahi' && body) {
    const a = family === 'mackerel' ? 0.06 : family === 'tuna' ? 0.00 : -0.04;
    const b = family === 'pomfret' ? 0.22 : 0.28;
    const h = family === 'pomfret' ? 0.06 : family === 'perch' ? 0.17 : family === 'bream' ? 0.11 : 0.13;
    if (z > a && z < b && body && y > body.top && y < body.top + h * Math.sin(clamp((z - a) / (b - a), 0, 1) * Math.PI)) return 'dorsal';
  }
  if (body && y < body.bot && y > body.bot - (family === 'mahi' ? 0.13 : 0.085) && z > -0.10 && z < 0.22) return 'anal';
  if ((family === 'tuna' || family === 'mackerel') && body && z > -0.32 && z < -0.06 && Math.abs(y) < 0.055 && Math.abs(y) > body.top * 0.25) {
    const slot = Math.floor((z + 0.32) / 0.032);
    const local = (z + 0.32) / 0.032 - slot;
    if (local < 0.48) return 'finlet';
  }
  return null;
}

type Palette = { back: RGB; upper: RGB; flank: RGB; belly: RGB; fin: RGB; finTip: RGB; mark: RGB; iris: RGB };
export type FishSkinPalette = Palette;

const PALETTE: Record<FishMeshFamily, Palette> = {
  pomfret: { back: [108, 128, 146], upper: [164, 182, 198], flank: [216, 224, 232], belly: [246, 248, 250], fin: [134, 148, 162], finTip: [74, 86, 100], mark: [84, 100, 118], iris: [224, 212, 180] },
  silvery: { back: [28, 72, 94], upper: [78, 146, 156], flank: [194, 212, 218], belly: [244, 248, 248], fin: [118, 146, 146], finTip: [62, 86, 88], mark: [226, 204, 72], iris: [232, 204, 118] },
  bream: { back: [168, 38, 46], upper: [214, 78, 72], flank: [238, 134, 118], belly: [250, 224, 212], fin: [204, 76, 68], finTip: [148, 36, 40], mark: [48, 118, 210], iris: [242, 184, 84] },
  perch: { back: [36, 58, 28], upper: [82, 112, 58], flank: [152, 168, 108], belly: [228, 230, 206], fin: [92, 114, 66], finTip: [48, 62, 36], mark: [18, 28, 16], iris: [222, 182, 68] },
  mackerel: { back: [10, 48, 122], upper: [28, 102, 164], flank: [160, 194, 214], belly: [240, 246, 250], fin: [38, 76, 126], finTip: [18, 42, 78], mark: [8, 20, 52], iris: [228, 220, 190] },
  cod: { back: [82, 62, 38], upper: [128, 102, 66], flank: [176, 150, 110], belly: [236, 226, 206], fin: [114, 88, 58], finTip: [70, 52, 34], mark: [48, 34, 20], iris: [216, 190, 124] },
  mahi: { back: [10, 124, 132], upper: [32, 186, 136], flank: [198, 214, 68], belly: [248, 238, 122], fin: [20, 132, 168], finTip: [10, 68, 126], mark: [16, 104, 192], iris: [244, 200, 58] },
  billfish: { back: [8, 34, 114], upper: [24, 82, 168], flank: [116, 160, 206], belly: [232, 240, 246], fin: [16, 50, 140], finTip: [6, 22, 72], mark: [152, 198, 244], iris: [214, 202, 162] },
  tuna: { back: [8, 22, 72], upper: [22, 56, 124], flank: [138, 164, 192], belly: [234, 240, 246], fin: [26, 54, 110], finTip: [236, 190, 44], mark: [244, 200, 46], iris: [232, 214, 156] },
};

function speciesMark(family: FishMeshFamily, z: number, y: number, body: BodyHit): number {
  const flank = clamp((body.top - y) / Math.max(0.001, body.top - body.bot), 0, 1);
  if (family === 'mackerel' && flank < 0.52) {
    const wave = Math.sin(z * 64 + Math.sin(flank * 14) * 1.4 + flank * 8);
    return smooth((wave - 0.12) * 2.2) * (1 - smooth((flank - 0.36) / 0.16));
  }
  if (family === 'bream' && flank < 0.44) {
    const n = valueNoise(z * 28, y * 32);
    return smooth((n - 0.68) * 5.0) * 0.72;
  }
  if (family === 'perch' && flank < 0.72) {
    const bar = Math.sin(z * 38 + valueNoise(z * 10, y * 10) * 1.6);
    return smooth((bar - 0.25) * 2.4) * (1 - smooth((flank - 0.45) / 0.28)) * 0.65;
  }
  if (family === 'mahi' && flank > 0.12 && flank < 0.76) {
    const n = valueNoise(z * 24, y * 24);
    return smooth((n - 0.64) * 5.5) * 0.78;
  }
  if (family === 'silvery') {
    return Math.exp(-Math.pow((flank - 0.42) * 22, 2)) * 0.82;
  }
  if (family === 'billfish' && flank > 0.12 && flank < 0.68) {
    const stripe = Math.sin(z * 48);
    return smooth((stripe - 0.52) * 3.0) * 0.48;
  }
  if (family === 'cod' && flank < 0.72) {
    const n = valueNoise(z * 18, y * 16);
    return smooth((n - 0.50) * 3.2) * 0.52;
  }
  if (family === 'tuna') {
    return Math.exp(-Math.pow((flank - 0.36) * 18, 2)) * 0.55;
  }
  return 0;
}

/** 鱼鳞高度场（供反照率明暗与切线空间法线贴图共同使用） */
function scaleHeight(z: number, y: number, family: FishMeshFamily): number {
  const freqZ = family === 'tuna' || family === 'mackerel' || family === 'billfish' ? 115 : 74;
  const freqY = freqZ * 1.18;
  const row = Math.floor(y * freqY);
  const shift = (row & 1) * 0.5;
  const u = z * freqZ + shift - Math.floor(z * freqZ + shift);
  const v = y * freqY - row;
  // 半圆形覆瓦鱼鳞：中心微凸、后缘收口
  const d = Math.hypot((u - 0.5) * 1.1, (v - 0.62) * 1.35);
  const dome = Math.max(0, 1 - d * d * 2.4);
  return Math.sqrt(dome);
}

function skinColor(family: FishMeshFamily, z: number, y: number, body: BodyHit, pal: Palette): RGB {
  const flank = clamp((body.top - y) / Math.max(0.001, body.top - body.bot), 0, 1);

  // 三段平滑反荫蔽（深色背部 -> 彩虹光泽上侧 -> 亮银/金腹侧）
  let tone: RGB;
  if (flank < 0.28) {
    tone = mix(pal.back, pal.upper, smooth(flank / 0.28));
  } else if (flank < 0.58) {
    tone = mix(pal.upper, pal.flank, smooth((flank - 0.28) / 0.30));
  } else {
    tone = mix(pal.flank, pal.belly, smooth((flank - 0.58) / 0.42));
  }

  // 覆瓦鳞片微光泽（头部鳃盖前方无鳞）
  const headMask = smooth((0.29 - z) / 0.04);
  const sc = scaleHeight(z, y, family);
  const scaleShade = lerp(1, 0.88 + sc * 0.16, headMask * 0.85);
  let rgb = scaleRgb(tone, scaleShade);

  // 细微有机肌理
  const n = (valueNoise(z * 42, y * 42) - 0.5) * 12;
  rgb = [rgb[0] + n, rgb[1] + n, rgb[2] + n];

  // 鱼种特征斑纹/条纹
  const mark = speciesMark(family, z, y, body);
  if (mark > 0) rgb = mix(rgb, pal.mark, mark * 0.78);

  // 湿润鱼体高光带（沿体侧上部）
  const sheen = Math.exp(-Math.pow((flank - 0.30) * 6.5, 2)) * 26;
  rgb = [rgb[0] + sheen, rgb[1] + sheen, rgb[2] + sheen];

  // 侧线（Lateral line）：从鳃盖后方微弧延伸至尾柄
  const latY = lerp(body.top, body.bot, 0.38 - Math.sin(clamp(body.t, 0, 1) * Math.PI) * 0.05);
  const latDist = Math.abs(y - latY);
  if (z < 0.28 && latDist < 0.0065) {
    const latMix = smooth(1 - latDist / 0.0065) * 0.32;
    rgb = scaleRgb(rgb, 1 - latMix);
  }

  // 鳃盖弧线（Operculum）：带暗缝 + 前缘金属亮边，清晰区分头与躯干
  const gillCurve = 0.215 + Math.sin((flank - 0.46) * 2.6) * 0.032;
  const gillDist = z - gillCurve;
  if (flank > 0.10 && flank < 0.90) {
    if (Math.abs(gillDist) < 0.0085) {
      rgb = scaleRgb(rgb, 0.50 + 0.50 * smooth(Math.abs(gillDist) / 0.0085));
    } else if (gillDist > 0.0085 && gillDist < 0.022) {
      const rim = smooth(1 - (gillDist - 0.0085) / 0.0135) * 28;
      rgb = [rgb[0] + rim, rgb[1] + rim, rgb[2] + rim];
    }
  }

  // 前鳃盖弧线（Preoperculum）：第二道细腻颊部折痕，增强鱼头写实解剖层次
  const preGillCurve = 0.278 + Math.sin((flank - 0.52) * 2.2) * 0.022;
  const preGillDist = Math.abs(z - preGillCurve);
  if (flank > 0.24 && flank < 0.84 && preGillDist < 0.0055) {
    rgb = scaleRgb(rgb, 0.78 + 0.22 * smooth(preGillDist / 0.0055));
  }

  // 嘴裂与上颌骨线（清晰鱼嘴特征）
  if (z > 0.355) {
    const mouthCurve = fishMouthLineY(z, body.top, body.bot);
    const mouthDist = Math.abs(y - mouthCurve);
    if (mouthDist < 0.0065) {
      rgb = mix(rgb, [20, 18, 22], smooth(1 - mouthDist / 0.0065) * 0.90);
    } else if (y > mouthCurve && mouthDist < 0.014) {
      // 上唇微高光
      const lip = smooth(1 - (mouthDist - 0.0065) / 0.0075) * 18;
      rgb = [rgb[0] + lip, rgb[1] + lip, rgb[2] + lip];
    }
  }

  // 鼻孔（位于眼睛前方偏上）
  const eye = fishEyeCoords(family);
  const eyeY = body.bot + (body.top - body.bot) * eye.yFrac;
  const nostrilDist = Math.hypot(z - (eye.z + eye.r * 2.1), y - (eyeY + eye.r * 0.35));
  if (nostrilDist < 0.0065) {
    rgb = mix(rgb, [18, 20, 24], smooth(1 - nostrilDist / 0.0065) * 0.75);
  }

  // 精准对齐 3D 眼球的多层写实鱼眼（眼眶暗环 + 金属虹膜 + 深黑瞳孔 + 角膜高光点）
  const er = Math.hypot((z - eye.z) / (eye.r * 1.25), (y - eyeY) / (eye.r * 1.15));
  if (er < 1.18) {
    if (er > 0.92) {
      // 眼眶暗边
      rgb = mix(rgb, [26, 30, 34], smooth(1 - Math.abs(er - 1.04) / 0.14) * 0.72);
    } else {
      const pupil = Math.hypot((z - eye.z - eye.r * 0.10) / (eye.r * 0.56), (y - eyeY) / (eye.r * 0.54));
      if (pupil < 1) {
        rgb = mix([10, 12, 16], [28, 34, 42], smooth(pupil) * 0.35);
      } else {
        const irisRing = smooth((er - 0.45) / 0.47);
        rgb = mix(pal.iris, scaleRgb(pal.iris, 0.52), irisRing * 0.65);
      }
      // 角膜高光点
      const glint = Math.hypot(z - (eye.z - eye.r * 0.26), y - (eyeY + eye.r * 0.26));
      if (glint < eye.r * 0.24) {
        rgb = mix(rgb, [255, 254, 248], smooth(1 - glint / (eye.r * 0.24)));
      }
    }
  }
  return rgb;
}

function finColor(family: FishMeshFamily, z: number, y: number, kind: string, body: BodyHit | null, pal: Palette): RGB {
  const rayFreq = kind === 'sail' ? 62 : kind === 'tail' ? 78 : 88;
  const rayWave = 0.5 + 0.5 * Math.sin((kind === 'tail' ? y : z) * rayFreq + (kind === 'tail' ? z * 16 : y * 12));
  const rayShade = 0.68 + 0.36 * Math.pow(rayWave, 2.0);
  const edgeGrad = body
    ? clamp(Math.abs(y - (y > 0 ? body.top : body.bot)) / (kind === 'sail' ? 0.40 : 0.16), 0, 1)
    : clamp((-0.36 - z) / 0.24, 0, 1);
  let rgb = mix(pal.fin, pal.finTip, smooth(edgeGrad));
  rgb = scaleRgb(rgb, rayShade);
  if (kind === 'finlet') rgb = PALETTE.tuna.mark;
  if (family === 'billfish' && kind === 'sail') {
    const spot = valueNoise(z * 26, y * 24);
    if (spot > 0.66) rgb = mix(rgb, [8, 18, 48], smooth((spot - 0.66) * 5.0) * 0.72);
  }
  return rgb;
}

function sampleFish(family: FishMeshFamily, z: number, y: number, palette: Palette): { rgb: RGB; alpha: number } | null {
  const body = bodyAt(family, z);
  if (body && y <= body.top && y >= body.bot) return { rgb: skinColor(family, z, y, body, palette), alpha: 255 };
  if (family === 'billfish' && z > 0.44 && z < 0.92 && Math.abs(y) < 0.016) return { rgb: PALETTE.billfish.back, alpha: 255 };
  const fin = finKind(family, z, y, body);
  if (fin) return { rgb: finColor(family, z, y, fin, body, palette), alpha: 238 };
  if (family === 'cod' && z > 0.22 && z < 0.32 && y < -0.04 && y > -0.13 && Math.abs(z - 0.27) < 0.01) {
    return { rgb: PALETTE.cod.mark, alpha: 255 };
  }
  return null;
}

function writePixel(data: Uint8Array, o: number, rgb: RGB, alpha: number) {
  data[o] = clamp(rgb[0], 0, 255);
  data[o + 1] = clamp(rgb[1], 0, 255);
  data[o + 2] = clamp(rgb[2], 0, 255);
  data[o + 3] = alpha;
}

/** 程序化写实侧面。opaque 时把鱼身以外填成邻近肤色，避免贴到网格上出现破洞。 */
export function paintFishRGBA(family: FishMeshFamily, width = 512, height = 512, opaque = false, palette = PALETTE[family]): Uint8Array {
  const data = new Uint8Array(width * height * 4);
  const { z0, z1, y0, y1 } = FISH_UV;
  for (let py = 0; py < height; py++) {
    const y = y1 - ((py + 0.5) / height) * (y1 - y0);
    for (let px = 0; px < width; px++) {
      const z = z0 + ((px + 0.5) / width) * (z1 - z0);
      const hit = sampleFish(family, z, y, palette);
      const o = (py * width + px) * 4;
      if (hit) writePixel(data, o, hit.rgb, opaque ? 255 : hit.alpha);
      else if (opaque) {
        const flank = clamp((y1 - y) / (y1 - y0), 0, 1);
        writePixel(data, o, mix(palette.back, palette.belly, flank), 255);
      }
    }
  }
  return data;
}

export function cookFishAlbedo(family: FishMeshFamily): TextureAsset {
  return {
    kind: 'texture',
    shape: { viewDimension: '2d', extent: { width: 512, height: 512 } },
    format: 'rgba8unorm-srgb',
    colorSpace: 'srgb',
    mips: { kind: 'generate' },
    data: paintFishRGBA(family, 512, 512, true),
  };
}

export function cookReefFishAlbedo(family: FishMeshFamily, palette: FishSkinPalette, size: number): TextureAsset {
  return {
    kind: 'texture', shape: { viewDimension: '2d', extent: { width: size, height: size } },
    format: 'rgba8unorm-srgb', colorSpace: 'srgb', mips: { kind: 'generate' },
    data: paintFishRGBA(family, size, size, true, palette),
  };
}

/** 程序化鱼体切线空间法线贴图（鱼鳞立体凹凸 + 鳃盖折痕 + 侧线沟槽 + 鳍条凹凸） */
export function cookFishNormal(family: FishMeshFamily, size = 512): TextureAsset {
  const data = new Uint8Array(size * size * 4);
  const { z0, z1, y0, y1 } = FISH_UV;
  const dz = (z1 - z0) / size;
  const dy = (y1 - y0) / size;

  const sampleH = (z: number, y: number): number => {
    const body = bodyAt(family, z);
    if (body && y <= body.top && y >= body.bot) {
      const flank = clamp((body.top - y) / Math.max(0.001, body.top - body.bot), 0, 1);
      const headMask = smooth((0.29 - z) / 0.04);
      let h = scaleHeight(z, y, family) * 0.45 * headMask;
      // 鳃盖沟槽（与反照率贴图 0.215 弧线完全一致）
      const gillCurve = 0.215 + Math.sin((flank - 0.46) * 2.6) * 0.032;
      const gillD = Math.abs(z - gillCurve);
      if (flank > 0.10 && flank < 0.90 && gillD < 0.014) {
        h -= (1 - smooth(gillD / 0.014)) * 0.95;
      }
      // 前鳃盖微折痕
      const preGillCurve = 0.278 + Math.sin((flank - 0.52) * 2.2) * 0.022;
      const preGillD = Math.abs(z - preGillCurve);
      if (flank > 0.24 && flank < 0.84 && preGillD < 0.008) {
        h -= (1 - smooth(preGillD / 0.008)) * 0.42;
      }
      // 嘴裂凹槽
      if (z > 0.355) {
        const mouthCurve = fishMouthLineY(z, body.top, body.bot);
        const mouthD = Math.abs(y - mouthCurve);
        if (mouthD < 0.009) {
          h -= (1 - smooth(mouthD / 0.009)) * 0.78;
        }
      }
      // 侧线微凹
      const latY = lerp(body.top, body.bot, 0.38 - Math.sin(clamp(body.t, 0, 1) * Math.PI) * 0.05);
      const latD = Math.abs(y - latY);
      if (z < 0.28 && latD < 0.008) {
        h -= (1 - smooth(latD / 0.008)) * 0.38;
      }
      return h;
    }
    const fin = finKind(family, z, y, body);
    if (fin) {
      const freq = fin === 'sail' ? 62 : fin === 'tail' ? 78 : 88;
      return Math.sin((fin === 'tail' ? y : z) * freq) * 0.55;
    }
    return 0;
  };

  for (let py = 0; py < size; py++) {
    const y = y1 - ((py + 0.5) / size) * (y1 - y0);
    for (let px = 0; px < size; px++) {
      const z = z0 + ((px + 0.5) / size) * (z1 - z0);
      const hx = (sampleH(z + dz, y) - sampleH(z - dz, y)) * 1.8;
      const hy = (sampleH(z, y + dy) - sampleH(z, y - dy)) * 1.8;
      const nx = -hx;
      const ny = hy;
      const nz = 1.0;
      const len = Math.hypot(nx, ny, nz) || 1;
      const o = (py * size + px) * 4;
      data[o] = Math.round(((nx / len) * 0.5 + 0.5) * 255);
      data[o + 1] = Math.round(((ny / len) * 0.5 + 0.5) * 255);
      data[o + 2] = Math.round(((nz / len) * 0.5 + 0.5) * 255);
      data[o + 3] = 255;
    }
  }
  return {
    kind: 'texture',
    shape: { viewDimension: '2d', extent: { width: size, height: size } },
    format: 'rgba8unorm',
    colorSpace: 'linear',
    mips: { kind: 'generate' },
    data,
  };
}

const FAMILIES: FishMeshFamily[] = ['silvery', 'pomfret', 'perch', 'bream', 'mackerel', 'cod', 'mahi', 'billfish', 'tuna'];

export function paintFishCanvas(canvas: HTMLCanvasElement, family: string): void {
  const key: FishMeshFamily = FAMILIES.includes(family as FishMeshFamily) ? (family as FishMeshFamily) : 'silvery';
  const w = canvas.width;
  const h = canvas.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const aspect = (FISH_UV.z1 - FISH_UV.z0) / (FISH_UV.y1 - FISH_UV.y0);
  let dw = w;
  let dh = Math.round(w / aspect);
  if (dh > h) {
    dh = h;
    dw = Math.round(h * aspect);
  }
  const src = paintFishRGBA(key, dw, dh, false);
  const image = ctx.createImageData(dw, dh);
  image.data.set(src);
  ctx.clearRect(0, 0, w, h);
  ctx.putImageData(image, Math.round((w - dw) / 2), Math.round((h - dh) / 2));
}
