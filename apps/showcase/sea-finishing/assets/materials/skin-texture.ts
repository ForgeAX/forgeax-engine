import type { TextureAsset } from '@forgeax/engine/types';

const SIZE = 512;

function hash2(x: number, y: number, seed: number): number {
  const n = Math.sin(x * 127.1 + y * 311.7 + seed * 74.7) * 43758.5453;
  return n - Math.floor(n);
}

function valueNoise(x: number, y: number, seed: number): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);
  const a = hash2(ix, iy, seed);
  const b = hash2(ix + 1, iy, seed);
  const c = hash2(ix, iy + 1, seed);
  const d = hash2(ix + 1, iy + 1, seed);
  return a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy;
}

function fbm(x: number, y: number, seed: number, octaves: number): number {
  let amp = 0.5;
  let freq = 1;
  let sum = 0;
  let norm = 0;
  for (let i = 0; i < octaves; i++) {
    sum += amp * (valueNoise(x * freq, y * freq, seed + i * 19) * 2 - 1);
    norm += amp;
    amp *= 0.5;
    freq *= 2.03;
  }
  return sum / Math.max(1e-4, norm);
}

/**
 * 皮肤细节法线贴图：纯多倍频有机噪声（毛孔 + 肤面微起伏）。
 *
 * 不用规则皱纹：sin 条带在这种密度下必然走样成「波纹管」条纹；
 * 有机噪声不会形成方向性条纹，只在高光里给出细微的皮肤颗粒感。
 * 强度压得很低，靠 normalScale 再整体缩放。
 */
export function cookSkinNormal(): TextureAsset {
  const data = new Uint8Array(SIZE * SIZE * 4);
  let o = 0;
  for (let y = 0; y < SIZE; y++) {
    const v = y / SIZE;
    for (let x = 0; x < SIZE; x++) {
      const u = x / SIZE;

      // 三个尺度叠加：肤面起伏、毛孔、极细纹理
      const macro = fbm(u * 22, v * 22, 5, 3);
      const pore = fbm(u * 110, v * 110, 11, 2);
      const micro = fbm(u * 220, v * 220, 19, 2);

      const nx = 0.16 * macro + 0.12 * pore + 0.06 * micro;
      const ny = 0.16 * macro + 0.10 * pore + 0.05 * micro;
      const nz = 1.0;
      const len = Math.hypot(nx, ny, nz);

      data[o++] = Math.round(((nx / len) * 0.5 + 0.5) * 255);
      data[o++] = Math.round(((ny / len) * 0.5 + 0.5) * 255);
      data[o++] = Math.round(((nz / len) * 0.5 + 0.5) * 255);
      data[o++] = 255;
    }
  }
  return {
    kind: 'texture',
    shape: { viewDimension: '2d', extent: { width: SIZE, height: SIZE } },
    format: 'rgba8unorm',
    colorSpace: 'linear',
    mips: { kind: 'generate' },
    data,
  };
}
