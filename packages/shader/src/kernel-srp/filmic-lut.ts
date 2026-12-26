import { TONEMAP_SHADER_MODE } from '../tonemap.js';
import type { KernelAssetApi } from './kernel-interfaces.js';
import {
  TEXTURE_FORMAT_RGBA8_UNORM,
  type TextureFormatCode,
  type TextureId,
} from './kernel-primitives.js';
import { type DirectOutputViewControl, encodeDirectOutputColor } from './output-effects.js';

export const FILMIC_LUT_SIZE = 32;

// Inverse of the shader's six-stop log shaper on [0, 1]. Red varies fastest.
// Only the neutral transform is baked. Exposure and dither remain per view.
export function bakeFilmicLut(): Uint8Array {
  const control: DirectOutputViewControl = {
    tonemapMode: TONEMAP_SHADER_MODE.filmic,
    exposure: 1,
    whitePoint: 4,
    outputGamut: 0,
  };
  const n = FILMIC_LUT_SIZE;
  const samples = Array.from({ length: n }, (_, i) => (2 ** ((6 * i) / (n - 1)) - 1) / 63);
  const data = new Uint8Array(n * n * n * 4);
  let offset = 0;
  for (const b of samples) {
    for (const g of samples) {
      for (const r of samples) {
        const color = encodeDirectOutputColor([r, g, b, 1], control);
        data[offset++] = Math.round(color[0] * 255);
        data[offset++] = Math.round(color[1] * 255);
        data[offset++] = Math.round(color[2] * 255);
        data[offset++] = 255;
      }
    }
  }
  return data;
}

// Resolve on first use, before encoding. Never change pipelines midway through
// a stable view, retry a rejected upload each frame, or retain the staging bytes.
export function createFilmicLut(assets: Pick<KernelAssetApi, 'createTexture' | 'destroyTexture'>) {
  let texture: TextureId | undefined;
  let attempted = false;
  return {
    get(): TextureId | undefined {
      if (attempted) return texture;
      attempted = true;
      const result = assets.createTexture(
        {
          width: FILMIC_LUT_SIZE,
          height: FILMIC_LUT_SIZE,
          arrayLayerCount: FILMIC_LUT_SIZE,
          dimension: '3d',
          format: TEXTURE_FORMAT_RGBA8_UNORM as TextureFormatCode,
          label: 'standard.filmic-srgb-lut',
        },
        bakeFilmicLut(),
      );
      if (result.ok && result.value !== 0) texture = result.value;
      return texture;
    },
    dispose(): void {
      attempted = true;
      if (texture) assets.destroyTexture(texture);
      texture = undefined;
    },
  };
}
