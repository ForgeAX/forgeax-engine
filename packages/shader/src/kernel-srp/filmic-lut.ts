import { TONEMAP_SHADER_MODE } from '../tonemap.js';
import type { KernelAssetApi } from './kernel-interfaces.js';
import {
  TEXTURE_FORMAT_RGB10A2_UNORM,
  TEXTURE_FORMAT_RGBA8_UNORM,
  type TextureFormatCode,
  type TextureId,
} from './kernel-primitives.js';
import { type DirectOutputViewControl, encodeDirectOutputColor } from './output-effects.js';

export const FILMIC_LUT_SIZE = 32;

type Transfer = 'srgb' | 'gamma22';

// Exposure, white balance, lens attenuation and dither stay per view. The explicit
// gamma volume uses the 14-stop log encoding from GammaCorrectionCommon.ush.
export function bakeFilmicLut(transfer: Transfer = 'srgb'): Uint8Array {
  const control: DirectOutputViewControl = {
    tonemapMode: TONEMAP_SHADER_MODE.filmic,
    exposure: 1,
    whitePoint: 4,
    outputGamut: 0,
  };
  const n = FILMIC_LUT_SIZE;
  const hdr = transfer === 'gamma22';
  const black = 0.18 * 2 ** ((-14 * 444) / 1023);
  const samples = Array.from({ length: n }, (_, i) =>
    hdr ? black * (2 ** ((14 * i) / (n - 1)) - 1) : (2 ** ((6 * i) / (n - 1)) - 1) / 63,
  );
  const data = new Uint8Array(n * n * n * 4);
  const packed = hdr ? new Uint32Array(data.buffer) : undefined;
  const encode = (linear: number) => Math.round(1023 * linear ** (1 / 2.2));
  const options = { encodeSrgb: !hdr };
  let offset = 0;
  for (const b of samples) {
    for (const g of samples) {
      for (const r of samples) {
        const color = encodeDirectOutputColor([r, g, b, 1], control, options);
        if (packed) {
          packed[offset++] =
            encode(color[0]) | (encode(color[1]) << 10) | (encode(color[2]) << 20) | (3 << 30);
          continue;
        }
        data[offset++] = Math.round(color[0] * 255);
        data[offset++] = Math.round(color[1] * 255);
        data[offset++] = Math.round(color[2] * 255);
        data[offset++] = 255;
      }
    }
  }
  return data;
}

export function createFilmicLut(assets: Pick<KernelAssetApi, 'createTexture' | 'destroyTexture'>) {
  // Two bounded, independent opt-in textures. A failed upload stays on the
  // analytic curve for this device, including across camera switches.
  const textures: Partial<Record<Transfer, TextureId | null>> = {};
  let disposed = false;
  return {
    get(transfer: Transfer = 'srgb'): TextureId | undefined {
      if (disposed) return undefined;
      const existing = textures[transfer];
      if (existing !== undefined) return existing ?? undefined;
      const result = assets.createTexture(
        {
          width: FILMIC_LUT_SIZE,
          height: FILMIC_LUT_SIZE,
          arrayLayerCount: FILMIC_LUT_SIZE,
          dimension: '3d',
          format: (transfer === 'srgb'
            ? TEXTURE_FORMAT_RGBA8_UNORM
            : TEXTURE_FORMAT_RGB10A2_UNORM) as TextureFormatCode,
          label: `standard.filmic-${transfer}-lut`,
        },
        bakeFilmicLut(transfer),
      );
      const texture = result.ok && result.value !== 0 ? result.value : null;
      textures[transfer] = texture;
      return texture ?? undefined;
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const texture of Object.values(textures)) if (texture) assets.destroyTexture(texture);
    },
  };
}
