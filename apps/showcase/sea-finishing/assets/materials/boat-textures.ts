import type { TextureAsset } from '@forgeax/engine/types';
import { departureWakeConfig } from '../shared/departure-wake.ts';
import { GameConfig, HarborReference } from '../shared/game-config.ts';
import { SKIFF, hullOuterHalfWidthAt } from '../geometry/boat-hull.ts';

/** Profiles of the actual hull cross-sections, encoded as half-width by length and height. */
export function cookBoatHullWaterProfile(): TextureAsset {
  const [width, height] = GameConfig.harborLife.boat_water_exclusion.profile_texture_size as [number, number];
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const localY = y / (height - 1) * SKIFF.sheerMaxM;
    for (let x = 0; x < width; x++) {
      const localZ = (x / (width - 1) - 0.5) * SKIFF.lengthM;
      const halfWidth = hullOuterHalfWidthAt(localZ, localY);
      const i = (y * width + x) * 4;
      data[i] = Math.floor(255 * Math.min(1, halfWidth / SKIFF.halfBeamM));
      data[i + 3] = 255;
    }
  }
  return { kind: 'texture', shape: { viewDimension: '2d', extent: { width, height } }, format: 'rgba8unorm', colorSpace: 'linear', mips: { kind: 'none' }, data };
}

function hash2(x: number, y: number): number {
  let n = Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ 0x51a7c3d1;
  n = Math.imul(n ^ (n >>> 13), 1274126177);
  return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
}

function valueNoise2(x: number, y: number, periodX: number, periodY: number): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const u = fx * fx * (3 - 2 * fx);
  const v = fy * fy * (3 - 2 * fy);
  const mod = (a: number, p: number) => ((a % p) + p) % p;
  const h = (a: number, b: number) => hash2(mod(a, periodX), mod(b, periodY));
  return (h(ix, iy) * (1 - u) + h(ix + 1, iy) * u) * (1 - v) + (h(ix, iy + 1) * (1 - u) + h(ix + 1, iy + 1) * u) * v;
}

function packNormal(dx: number, dy: number): [number, number, number] {
  const len = Math.hypot(dx, dy, 1);
  return [
    Math.round(((-dx / len) * 0.5 + 0.5) * 255),
    Math.round(((-dy / len) * 0.5 + 0.5) * 255),
    Math.round(((1 / len) * 0.5 + 0.5) * 255),
  ];
}

/**
 * 程序化海钓艇 EVA 仿柚木防滑甲板纹理（SeaDek 风格：暖浅柚木条板 + 深灰防水嵌缝 + 拉丝颗粒）。
 */
export function cookBoatDeckTeakAlbedo(size = 256): TextureAsset {
  const data = new Uint8Array(size * size * 4);
  const plankCount = 8;
  const plankPx = size / plankCount;
  const seamHalf = 1.4;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const plankIdx = Math.floor(x / plankPx);
      const localX = x - plankIdx * plankPx;
      const distSeam = Math.min(localX, plankPx - localX);
      const isSeam = distSeam < seamHalf;

      // 拉丝细纹 + 每条木板微弱色差
      const plankTint = (hash2(plankIdx, 17) - 0.5) * 0.06;
      const grain = (valueNoise2((x / size) * 48, (y / size) * 6, 48, 6) - 0.5) * 0.08;
      const brush = (hash2(x, y) - 0.5) * 0.035;

      let r: number;
      let g: number;
      let b: number;
      if (isSeam) {
        // 深炭灰防水胶缝（线性空间）
        const k = 0.85 + brush * 0.5;
        r = 0.032 * k;
        g = 0.035 * k;
        b = 0.038 * k;
      } else {
        // 温暖的海泡浅柚木色（线性空间，匹配 ACES Filmic 与港口木色）
        const edgeShade = distSeam < seamHalf + 1.5 ? 0.86 : 1.0;
        const v = (1 + plankTint + grain + brush) * edgeShade;
        r = 0.39 * v;
        g = 0.25 * v;
        b = 0.125 * v;
      }

      const i = (y * size + x) * 4;
      data[i] = Math.round(Math.min(1, Math.max(0, r)) * 255);
      data[i + 1] = Math.round(Math.min(1, Math.max(0, g)) * 255);
      data[i + 2] = Math.round(Math.min(1, Math.max(0, b)) * 255);
      data[i + 3] = 255;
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

/**
 * 程序化海钓艇仿柚木防滑甲板法线图：凹陷嵌缝 + 细腻防滑拉丝。
 */
export function cookBoatDeckTeakNormal(size = 256): TextureAsset {
  const height = new Float32Array(size * size);
  const plankCount = 8;
  const plankPx = size / plankCount;
  const seamHalf = 1.5;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const localX = x % plankPx;
      const distSeam = Math.min(localX, plankPx - localX);
      const seamDepth = distSeam < seamHalf ? -0.75 * (1 - distSeam / seamHalf) : 0;
      const brush = (valueNoise2((x / size) * 64, (y / size) * 16, 64, 16) - 0.5) * 0.12;
      height[y * size + x] = seamDepth + brush;
    }
  }

  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const xm = (x - 1 + size) % size;
      const xp = (x + 1) % size;
      const ym = (y - 1 + size) % size;
      const yp = (y + 1) % size;
      const dx = (height[y * size + xp]! - height[y * size + xm]!) * 2.2;
      const dy = (height[yp * size + x]! - height[ym * size + x]!) * 2.2;
      const [nr, ng, nb] = packNormal(dx, dy);
      const i = (y * size + x) * 4;
      data[i] = nr;
      data[i + 1] = ng;
      data[i + 2] = nb;
      data[i + 3] = 255;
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

/**
 * 程序化游艇菱格海洋皮革坐垫法线图（diamond-quilted marine vinyl）。
 */
export function cookBoatCushionNormal(size = 256): TextureAsset {
  const height = new Float32Array(size * size);
  const quilt = HarborReference.boat_finish.quilt;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = (x / size) * quilt.cells;
      const v = (y / size) * quilt.cells;
      // A smooth crown with a recessed seam avoids a sharp ridge through each diamond.
      const a = Math.cos(Math.PI * (u + v)), b = Math.cos(Math.PI * (u - v));
      const dome = (a*b) ** 2;
      const puff = quilt.puff * dome - quilt.stitch * Math.exp(-dome / quilt.stitch);
      const pebble = (valueNoise2(x / size * quilt.freq, y / size * quilt.freq, quilt.freq, quilt.freq) - .5) * quilt.grain;
      height[y * size + x] = puff + pebble;
    }
  }

  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const xm = (x - 1 + size) % size;
      const xp = (x + 1) % size;
      const ym = (y - 1 + size) % size;
      const yp = (y + 1) % size;
      const dx = (height[y * size + xp]! - height[y * size + xm]!) * 2.0;
      const dy = (height[yp * size + x]! - height[ym * size + x]!) * 2.0;
      const [nr, ng, nb] = packNormal(dx, dy);
      const i = (y * size + x) * 4;
      data[i] = nr;
      data[i + 1] = ng;
      data[i + 2] = nb;
      data[i + 3] = 255;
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


/**
 * 程序化船尾泡沫碎片纹理。四周不规则羽化，内部保留透明水隙和大小各异的泡沫纹理。
 */
export function cookBoatWakeFoam(size = departureWakeConfig.texture_size): TextureAsset {
  const data = new Uint8Array(size * size * 4);
  const smooth = (t: number) => {
    const x = Math.max(0, Math.min(1, t));
    return x * x * (3 - 2 * x);
  };
  const cfg = departureWakeConfig;
  const [coarse, middle, fine] = cfg.foam_pattern_scales;
  for (let y = 0; y < size; y++) {
    const v = (y + 0.5) / size;
    for (let x = 0; x < size; x++) {
      const u = (x + 0.5) / size;
      const radius = Math.hypot(u * 2 - 1, v * 2 - 1);
      const n1 = valueNoise2(u * coarse!, v * coarse!, 32, 32);
      const n2 = valueNoise2(u * middle! + 3.7, v * middle! + 1.9, 64, 64);
      const n3 = valueNoise2(u * fine! + 9.1, v * fine!, 128, 128);
      const edge = (1 - smooth((radius - 0.4) / 0.6)) * smooth((1 - radius) * 5);
      // 大簇泡沫间留出明显水隙，细噪声在泡沫边缘形成卷曲泡膜纹理。
      const cluster = smooth((n1 * 0.55 + n2 * 0.35 + n3 * 0.1 - cfg.foam_threshold) / cfg.foam_softness);
      const bubbleRims = 1 - smooth(Math.abs(n3 - 0.5) * 5);
      const holes = smooth((n2 - 0.11) / 0.36);
      const alpha = edge * cluster * holes * (0.65 + 0.35 * bubbleRims);
      const core = smooth((alpha - 0.15) / 0.65);
      const o = (y * size + x) * 4;
      data[o] = Math.round((0.8 + 0.2 * core) * 255);
      data[o + 1] = Math.round((0.91 + 0.09 * core) * 255);
      data[o + 2] = Math.round((0.94 + 0.06 * core) * 255);
      data[o + 3] = Math.round(alpha * 255);
    }
  }
  return {
    kind: 'texture',
    shape: { viewDimension: '2d', extent: { width: size, height: size } },
    format: 'rgba8unorm-srgb',
    colorSpace: 'srgb',
    mips: { kind: 'generate' },
    data,
  };
}

/**
 * 程序化船身两侧破浪飞溅水花与水珠纹理（RGBA 半透明：根部激浪白沫 + 上缘飞散水珠雾气）。
 */
export function cookBoatSprayMist(size = 256): TextureAsset {
  const data = new Uint8Array(size * size * 4);
  const smooth = (t: number) => {
    const x = Math.max(0, Math.min(1, t));
    return x * x * (3 - 2 * x);
  };
  for (let y = 0; y < size; y++) {
    const v = (y + 0.5) / size; // 0=船首起浪点，1=船尾飞散端
    const bowFade = smooth(v / 0.10);
    const sternFade = 1 - smooth((v - 0.62) / 0.38);
    for (let x = 0; x < size; x++) {
      const u = (x + 0.5) / size; // 0=水线根部，1=空中飞溅外缘
      const rootSheet = (1 - smooth(u / 0.68)) * 0.88;
      // 斜向后上方抛射的水花条纹与离散水滴颗粒
      const streak = valueNoise2(u * 18 - v * 14, v * 32, 64, 64);
      const droplets = valueNoise2(u * 52, v * 68, 96, 96);
      const fineDrops = hash2(x * 3 + 7, y * 5 + 11) > 0.78 ? 0.55 : 0;
      const plume = smooth((streak * 0.58 + droplets * 0.42 - 0.32 - u * 0.28) / 0.30);
      const outerFade = 1 - smooth((u - 0.72) / 0.28);
      const rawAlpha = Math.max(rootSheet * (0.55 + 0.45 * streak), (plume + fineDrops * plume) * outerFade);
      const alpha = Math.max(0, Math.min(1, rawAlpha * bowFade * sternFade * outerFade * 0.94));

      const bright = 0.86 + 0.14 * (1 - u * 0.5);
      const o = (y * size + x) * 4;
      data[o] = Math.round(bright * 246);
      data[o + 1] = Math.round(bright * 252);
      data[o + 2] = Math.round(bright * 255);
      data[o + 3] = Math.round(alpha * 255);
    }
  }
  return {
    kind: 'texture',
    shape: { viewDimension: '2d', extent: { width: size, height: size } },
    format: 'rgba8unorm-srgb',
    colorSpace: 'srgb',
    mips: { kind: 'generate' },
    data,
  };
}
