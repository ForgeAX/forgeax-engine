import type { TextureAsset } from '@forgeax/engine/types';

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

function twillSample(x: number, y: number, size: number, cells = 24): { isWarp: boolean; strand: number; height: number } {
  const gx = (x / size) * cells;
  const gy = (y / size) * cells;
  const ix = Math.floor(gx);
  const iy = Math.floor(gy);
  const fx = gx - ix;
  const fy = gy - iy;
  // 2x2 斜纹碳纤维编织（2x2 Twill Carbon Weave）
  const phase = ((ix + iy) % 4 + 4) % 4;
  const isWarp = phase < 2;
  const along = isWarp ? fy : fx;
  const across = isWarp ? fx : fy;
  const crown = Math.sin(Math.min(1, Math.max(0, across)) * Math.PI);
  const strand = 0.65 + 0.35 * Math.sin(along * Math.PI * 6);
  const height = crown * (isWarp ? 0.85 : 0.72) + strand * 0.12;
  return { isWarp, strand, height };
}

/**
 * 程序化 2×2 斜纹碳纤维钓竿竿身反照率贴图（线性空间）。
 */
export function cookCarbonWeaveAlbedo(size = 256): TextureAsset {
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const { isWarp, strand, height } = twillSample(x, y, size, 24);
      const base = isWarp ? 0.032 : 0.056;
      const tone = base + height * 0.042 + strand * 0.014;
      const i = (y * size + x) * 4;
      data[i] = Math.round(Math.min(1, tone * 0.92) * 255);
      data[i + 1] = Math.round(Math.min(1, tone * 0.98) * 255);
      data[i + 2] = Math.round(Math.min(1, tone * 1.12) * 255);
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
 * 程序化 2×2 斜纹碳纤维竿身法线贴图。
 */
export function cookCarbonWeaveNormal(size = 256): TextureAsset {
  const h = new Float32Array(size * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      h[y * size + x] = twillSample(x, y, size, 24).height;
    }
  }
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const xm = (x - 1 + size) % size;
      const xp = (x + 1) % size;
      const ym = (y - 1 + size) % size;
      const yp = (y + 1) % size;
      const dx = (h[y * size + xp]! - h[y * size + xm]!) * 1.8;
      const dy = (h[yp * size + x]! - h[ym * size + x]!) * 1.8;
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

function corkPit(u: number, v: number): { grain: number; pit: number } {
  const grain =
    valueNoise2(u * 14, v * 28, 14, 28) * 0.55 +
    valueNoise2(u * 36 + 5.1, v * 64 + 2.3, 36, 64) * 0.45;
  // 横向天然软木皮孔纹（Lenticels）
  const poreNoise = valueNoise2(u * 18 + 3.2, v * 52 + 7.4, 18, 52);
  const pit = poreNoise > 0.68 ? Math.min(1, (poreNoise - 0.68) * 4.5) : 0;
  return { grain, pit };
}

/**
 * 程序化天然软木握把反照率贴图（暖棕软木颗粒 + 有机暗色皮孔）。
 */
export function cookCorkGripAlbedo(size = 256): TextureAsset {
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const { grain, pit } = corkPit(u, v);
      const speckle = (hash2(x, y) - 0.5) * 0.05;
      const tone = 0.86 + grain * 0.28 + speckle - pit * 0.44;
      const r = Math.min(1, Math.max(0, 0.56 * tone));
      const g = Math.min(1, Math.max(0, 0.39 * tone));
      const b = Math.min(1, Math.max(0, 0.21 * tone));
      const i = (y * size + x) * 4;
      data[i] = Math.round(r * 255);
      data[i + 1] = Math.round(g * 255);
      data[i + 2] = Math.round(b * 255);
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
 * 程序化天然软木握把法线贴图（颗粒起伏 + 皮孔微凹）。
 */
export function cookCorkGripNormal(size = 256): TextureAsset {
  const h = new Float32Array(size * size);
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const { grain, pit } = corkPit(u, v);
      h[y * size + x] = grain * 0.32 - pit * 0.72;
    }
  }
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const xm = (x - 1 + size) % size;
      const xp = (x + 1) % size;
      const ym = (y - 1 + size) % size;
      const yp = (y + 1) % size;
      const dx = (h[y * size + xp]! - h[y * size + xm]!) * 2.2;
      const dy = (h[yp * size + x]! - h[ym * size + x]!) * 2.2;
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
 * 程序化 EVA 防滑发泡握把法线贴图（细密菱格压花 + 微孔质感）。
 */
export function cookEvaGripNormal(size = 256): TextureAsset {
  const h = new Float32Array(size * size);
  const cells = 28;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = (x / size) * cells;
      const v = (y / size) * cells;
      const d1 = Math.abs((((u + v) % 1) + 1) % 1 - 0.5) * 2;
      const d2 = Math.abs((((u - v) % 1) + 1) % 1 - 0.5) * 2;
      const knurl = Math.min(d1, d2) * 0.45;
      const foam = (hash2(x, y) - 0.5) * 0.14;
      h[y * size + x] = knurl + foam;
    }
  }
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const xm = (x - 1 + size) % size;
      const xp = (x + 1) % size;
      const ym = (y - 1 + size) % size;
      const yp = (y + 1) % size;
      const dx = (h[y * size + xp]! - h[y * size + xm]!) * 1.9;
      const dy = (h[yp * size + x]! - h[ym * size + x]!) * 1.9;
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
