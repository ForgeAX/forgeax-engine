import type { TextureAsset } from '@forgeax/engine/types';
import { GameConfig } from '../shared/game-config.ts';

const config = GameConfig.environment;

/** Lowest ray elevation that intersects the configured visible cloud extent. */
export const cloudHorizonStart = config.cloud_height_m / Math.hypot(config.cloud_height_m, config.cloud_extent_m);

function hash(x: number, y: number, period: number): number {
  const a = ((x % period) + period) % period;
  const b = ((y % period) + period) % period;
  let n = Math.imul(a + 1, 374761393) ^ Math.imul(b + 1, 668265263) ^ config.cloud_texture_seed;
  n = Math.imul(n ^ (n >>> 13), 1274126177);
  return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
}

function cloudNoise(u: number, v: number, period: number): number {
  const x = u * period, y = v * period;
  const ix = Math.floor(x), iy = Math.floor(y);
  const fx = x - ix, fy = y - iy;
  const sx = fx * fx * (3 - 2 * fx), sy = fy * fy * (3 - 2 * fy);
  const mix = (a: number, b: number, t: number) => a + (b - a) * t;
  return mix(mix(hash(ix, iy, period), hash(ix + 1, iy, period), sx), mix(hash(ix, iy + 1, period), hash(ix + 1, iy + 1, period), sx), sy);
}

/** Tileable cloud-density texture, generated once rather than raymarching cloud volumes. */
export function cookWeatherCloudTexture(): TextureAsset {
  const size = config.cloud_texture_size, period = config.cloud_texture_period;
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const u = x / size, v = y / size;
    const density = cloudNoise(u, v, period) * 0.65 + cloudNoise(u, v, period * 2) * 0.25 + cloudNoise(u, v, period * 4) * 0.1;
    const i = (y * size + x) * 4;
    data[i] = data[i + 1] = data[i + 2] = Math.round(density * 255);
    data[i + 3] = 255;
  }
  return { kind: 'texture', shape: { viewDimension: '2d', extent: { width: size, height: size } }, format: 'rgba8unorm', colorSpace: 'linear', mips: { kind: 'generate' }, data };
}
