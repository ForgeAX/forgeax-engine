import { halfFloat } from '@forgeax/engine-math';
import {
  deriveTextureLayout,
  isCompressedFormat,
  srgbChannelToLinear,
  type TextureAsset,
} from '@forgeax/engine-types';
import { COOKIE_SLICE_MIP_CHAIN_BYTES, COOKIE_SLICE_SIZE } from './resources';

/**
 * The fixed GPU representation consumed by the extended-lighting Cookie
 * array. The matrix is deliberately keyed by Cookie slice rather than by
 * light: it carries only the source texture aspect correction. The shader
 * still owns the light-local basis, roll, and outer-cone projection, so one
 * Cookie can be shared by Spots with different directions or cone angles.
 */
/**
 * How a light-texture slice is filled. `mip-chain` is the CPU-prepared linear
 * RGBA8 chain (level 0 at 256x256 first, down to 1x1); `gpu-resample` names a
 * block-compressed source the renderer decodes and resamples on the GPU into
 * the same chain, since block formats have no CPU decoder.
 */
export type LightTextureSource =
  | { readonly kind: 'mip-chain'; readonly data: Uint8Array }
  | { readonly kind: 'gpu-resample'; readonly asset: TextureAsset };

interface CookieProjection {
  readonly source: LightTextureSource;
  readonly matrix: Float32Array;
  readonly aspect: number;
}

const COOKIE_PROJECTION_CACHE = new WeakMap<TextureAsset, CookieProjection | null>();

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

/**
 * One source texel encoding: bytes per texel, the colour space its format
 * requires, and a reader that writes linear RGBA for texel `index`.
 */
interface SourceDecoder {
  readonly bytesPerTexel: number;
  readonly colorSpace: TextureAsset['colorSpace'];
  read(bytes: Uint8Array, view: DataView, index: number, out: Float32Array, at: number): void;
}

function unorm8Decoder(srgb: boolean, bgra: boolean): SourceDecoder {
  const toLinear = (value: number) => (srgb ? srgbChannelToLinear(value / 255) : value / 255);
  return {
    bytesPerTexel: 4,
    colorSpace: srgb ? 'srgb' : 'linear',
    read(bytes, _view, index, out, at) {
      const base = index * 4;
      out[at] = toLinear(bytes[base + (bgra ? 2 : 0)] ?? 0);
      out[at + 1] = toLinear(bytes[base + 1] ?? 0);
      out[at + 2] = toLinear(bytes[base + (bgra ? 0 : 2)] ?? 0);
      out[at + 3] = (bytes[base + 3] ?? 0) / 255;
    },
  };
}

function floatDecoder(bytesPerChannel: 2 | 4): SourceDecoder {
  return {
    bytesPerTexel: bytesPerChannel * 4,
    colorSpace: 'linear',
    read(_bytes, view, index, out, at) {
      for (let channel = 0; channel < 4; channel += 1) {
        const offset = (index * 4 + channel) * bytesPerChannel;
        const value =
          bytesPerChannel === 2
            ? halfFloat.f16ToF32(view.getUint16(offset, true))
            : view.getFloat32(offset, true);
        // The slice is RGBA8: HDR sources keep their shape below 1 and clip
        // above it, so `intensity` stays the light's absolute scale.
        out[at + channel] = Number.isFinite(value) ? clamp01(value) : 0;
      }
    },
  };
}

const R8_DECODER: SourceDecoder = {
  bytesPerTexel: 1,
  colorSpace: 'linear',
  read(bytes, _view, index, out, at) {
    const value = (bytes[index] ?? 0) / 255;
    out[at] = value;
    out[at + 1] = value;
    out[at + 2] = value;
    out[at + 3] = 1;
  },
};

const SOURCE_DECODERS: Partial<Record<GPUTextureFormat, SourceDecoder>> = {
  rgba8unorm: unorm8Decoder(false, false),
  'rgba8unorm-srgb': unorm8Decoder(true, false),
  bgra8unorm: unorm8Decoder(false, true),
  'bgra8unorm-srgb': unorm8Decoder(true, true),
  r8unorm: R8_DECODER,
  rgba16float: floatDecoder(2),
  rgba32float: floatDecoder(4),
};

/** Corner-aligned linear interpolation on expansion, covered-texel mean on reduction. */
function resampleLine(
  source: Float32Array,
  target: Float32Array,
  length: number,
  start: number,
  step: number,
  targetStart: number,
): void {
  const scale = length / COOKIE_SLICE_SIZE;
  for (let i = 0; i < COOKIE_SLICE_SIZE; i++) {
    const out = targetStart + i * step;
    if (scale < 1) {
      const x = ((i + 0.5) / COOKIE_SLICE_SIZE) * (length - 1);
      const left = Math.floor(x);
      const a = start + left * step;
      const b = start + Math.min(left + 1, length - 1) * step;
      const t = x - left;
      for (let c = 0; c < 4; c++)
        target[out + c] = (source[a + c] as number) * (1 - t) + (source[b + c] as number) * t;
    } else {
      const begin = i * scale;
      const end = begin + scale;
      for (let c = 0; c < 4; c++) {
        let sum = 0;
        for (let x = Math.floor(begin); x < Math.ceil(end); x++) {
          const coverage = Math.min(end, x + 1) - Math.max(begin, x);
          sum += (source[start + x * step + c] as number) * coverage;
        }
        target[out + c] = sum / scale;
      }
    }
  }
}

/** Decode source rows straight into the horizontal filter, retaining only the f32 intermediates. */
function resampleCookie(asset: TextureAsset, decoder: SourceDecoder): Float32Array {
  const { width, height } = asset.shape.extent;
  const stride = COOKIE_SLICE_SIZE * 4;
  const horizontal = new Float32Array(height * stride);
  const row = width === COOKIE_SLICE_SIZE ? horizontal : new Float32Array(width * 4);
  const view = new DataView(asset.data.buffer, asset.data.byteOffset, asset.data.byteLength);
  for (let y = 0; y < height; y++) {
    const offset = row === horizontal ? y * stride : 0;
    for (let x = 0; x < width; x++)
      decoder.read(asset.data, view, y * width + x, row, offset + x * 4);
    if (row !== horizontal) resampleLine(row, horizontal, width, 0, 4, y * stride);
  }
  if (height === COOKIE_SLICE_SIZE) return horizontal;
  const level = new Float32Array(COOKIE_SLICE_SIZE * stride);
  for (let column = 0; column < stride; column += 4)
    resampleLine(horizontal, level, height, column, stride, column);
  return level;
}

function buildMipChain(level: Float32Array): Uint8Array {
  const data = new Uint8Array(COOKIE_SLICE_MIP_CHAIN_BYTES);
  let offset = 0;
  for (let size = COOKIE_SLICE_SIZE; size > 0; size >>= 1) {
    const row = size * 4;
    for (let i = 0; i < size * row; i++)
      data[offset++] = Math.round(clamp01(level[i] as number) * 255);
    // A reduced texel overwrites only values already consumed in this level.
    let destination = 0;
    for (let y = 0; y + 1 < size; y += 2) {
      for (let x = 0; x < size; x += 2) {
        const top = y * row + x * 4;
        for (let c = 0; c < 4; c++) {
          const i = top + c;
          level[destination++] =
            ((level[i] as number) +
              (level[i + 4] as number) +
              (level[i + row] as number) +
              (level[i + row + 4] as number)) *
            0.25;
        }
      }
    }
  }
  return data;
}

/**
 * Project a 2D Cookie or RectAreaLight source texture into the renderer's
 * fixed linear 256x256 mipmapped array slice. Uncompressed RGBA8 and BGRA8 in
 * either colour space, R8 grayscale, RGBA16F and RGBA32F (clipped to [0, 1])
 * are decoded here, any size, with only level 0 of a packed chain read. GPU
 * block formats (BC/ETC2/ASTC) are handed to the renderer's GPU resample,
 * which applies the same filter. This is a producer-boundary operation cached
 * by the immutable TextureAsset object, so the frame path never decodes or
 * resamples the source repeatedly.
 */
export function prepareCookieProjection(asset: TextureAsset): CookieProjection | undefined {
  if (COOKIE_PROJECTION_CACHE.has(asset)) {
    return COOKIE_PROJECTION_CACHE.get(asset) ?? undefined;
  }
  const decoder = SOURCE_DECODERS[asset.format];
  const { width, height } = asset.shape.extent;
  const valid =
    decoder !== undefined &&
    asset.shape.viewDimension === '2d' &&
    asset.colorSpace === decoder.colorSpace &&
    Number.isSafeInteger(width) &&
    Number.isSafeInteger(height) &&
    width > 0 &&
    height > 0 &&
    asset.data.byteLength >= width * height * decoder.bytesPerTexel;
  const compressed =
    decoder === undefined &&
    isCompressedFormat(asset.format) &&
    asset.shape.viewDimension === '2d' &&
    asset.mips.kind !== 'generate' &&
    asset.colorSpace === (asset.format.endsWith('-srgb') ? 'srgb' : 'linear') &&
    deriveTextureLayout({
      shape: asset.shape,
      format: asset.format,
      mips: asset.mips,
      actualByteLength: asset.data.byteLength,
    }).ok;
  if (!valid && !compressed) {
    COOKIE_PROJECTION_CACHE.set(asset, null);
    return undefined;
  }

  // Linear box-filtered mips are averaged from the float level 0 so each
  // level stays the true footprint mean; alpha is preserved for Cookie
  // semantics and ignored by RectAreaLight source textures.
  const source: LightTextureSource =
    decoder === undefined
      ? { kind: 'gpu-resample', asset }
      : {
          kind: 'mip-chain',
          data: buildMipChain(resampleCookie(asset, decoder)),
        };

  // Column-major mat4. The shader multiplies the unprojected local
  // (x/depth, y/depth) pair by this aspect-only matrix, then applies the
  // Spot's outer-cone tangent and the [0,1] translation. Keeping outerCone
  // out of this slice-keyed matrix allows one Cookie to be shared by lights.
  const matrix = new Float32Array(16);
  matrix[0] = asset.shape.extent.height / asset.shape.extent.width;
  matrix[5] = 1;
  matrix[10] = 1;
  matrix[15] = 1;
  const projection = {
    source,
    matrix,
    aspect: asset.shape.extent.width / asset.shape.extent.height,
  };
  COOKIE_PROJECTION_CACHE.set(asset, projection);
  return projection;
}

/** Create the deterministic identity payload used for unused Cookie slices. */
export function createCookieProjectionMatrixData(count: number): Float32Array {
  const data = new Float32Array(count * 16);
  for (let index = 0; index < count; index += 1) {
    const base = index * 16;
    data[base] = 1;
    data[base + 5] = 1;
    data[base + 10] = 1;
    data[base + 15] = 1;
  }
  return data;
}
