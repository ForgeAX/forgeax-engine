import type {
  DecodedImage,
  ImageError,
  ImageErrorDetailFor,
  TextureAsset,
} from '@forgeax/engine-types';
import { err, ok, type Result } from '@forgeax/engine-types';
import { imageError } from './errors.js';

/** Four finite RGBA8 channels in source order. */
export type PixelColor =
  | readonly [number, number, number, number]
  | Readonly<{ r: number; g: number; b: number; a: number }>;

/** Optional source rectangle for a blit; coordinates are rounded and clipped. */
export interface PixelSurfaceRect {
  readonly x?: number;
  readonly y?: number;
  readonly width?: number;
  readonly height?: number;
}

export interface PixelSurfaceNoiseOptions {
  /** Inclusive lower channel bound, default 0. */
  readonly min?: number;
  /** Inclusive upper channel bound, default 255. */
  readonly max?: number;
  /** Alpha written for every generated pixel, default 255. */
  readonly alpha?: number;
}

export interface PixelSurfaceOptions
  extends Pick<DecodedImage, 'width' | 'height'>,
    Partial<Pick<DecodedImage, 'colorSpace' | 'mipmap'>> {}

export interface PixelSurface
  extends Pick<DecodedImage, 'width' | 'height' | 'colorSpace' | 'mipmap'> {
  /** Tight RGBA8 level-zero bytes in row-major order. */
  readonly data: Uint8Array;

  setPixel(x: number, y: number, color: PixelColor): Result<void, ImageError>;
  fillRect(
    x: number,
    y: number,
    width: number,
    height: number,
    color: PixelColor,
  ): Result<void, ImageError>;
  fillCircle(cx: number, cy: number, radius: number, color: PixelColor): Result<void, ImageError>;
  blit(
    source: PixelSurface,
    destinationX: number,
    destinationY: number,
    sourceRect?: PixelSurfaceRect,
  ): Result<void, ImageError>;
  /** Fill RGB channels with deterministic seeded noise and set alpha uniformly. */
  noise(seed: number, options?: PixelSurfaceNoiseOptions): Result<void, ImageError>;

  toDecodedImage(): DecodedImage;
  toTextureAsset(): TextureAsset;
}

type SurfaceOperation = ImageErrorDetailFor<'image-surface-invalid'>['operation'];

function invalid(
  operation: SurfaceOperation,
  field: string,
  value: string | number,
  expected: string,
): Result<never, ImageError> {
  return err(imageError({ code: 'image-surface-invalid', operation, field, value, expected }));
}

function positiveDimension(
  operation: SurfaceOperation,
  field: string,
  value: number,
): Result<number, ImageError> {
  return Number.isInteger(value) && value > 0
    ? ok(value)
    : invalid(operation, field, value, 'a positive integer');
}

function roundedParams(
  operation: SurfaceOperation,
  pairs: readonly (readonly [string, number])[],
): Result<number[], ImageError> {
  const out: number[] = [];
  for (const [field, value] of pairs) {
    if (!Number.isFinite(value)) return invalid(operation, field, String(value), 'a finite number');
    out.push(Math.round(value));
  }
  return ok(out);
}

function checkByteRange(
  operation: SurfaceOperation,
  pairs: readonly (readonly [string, number | undefined])[],
): Result<number[], ImageError> {
  const out: number[] = [];
  for (const [field, value] of pairs) {
    if (value === undefined || !Number.isFinite(value) || value < 0 || value > 255) {
      return invalid(operation, field, value ?? 'missing', 'a finite number in [0, 255]');
    }
    out.push(Math.round(value));
  }
  return ok(out);
}

function colorChannels(
  operation: SurfaceOperation,
  color: PixelColor,
): Result<readonly number[], ImageError> {
  const channels = Array.isArray(color)
    ? color
    : color !== null && typeof color === 'object'
      ? [
          (color as Readonly<{ r: number; g: number; b: number; a: number }>).r,
          (color as Readonly<{ r: number; g: number; b: number; a: number }>).g,
          (color as Readonly<{ r: number; g: number; b: number; a: number }>).b,
          (color as Readonly<{ r: number; g: number; b: number; a: number }>).a,
        ]
      : undefined;
  if (channels === undefined || channels.length !== 4) {
    return invalid(operation, 'color', 'malformed', 'four finite RGBA8 channels');
  }
  return checkByteRange(operation, [
    ['color[0]', channels[0]],
    ['color[1]', channels[1]],
    ['color[2]', channels[2]],
    ['color[3]', channels[3]],
  ]);
}

function rectangle(
  operation: 'fill-rect' | 'blit',
  x: number,
  y: number,
  width: number,
  height: number,
): Result<readonly [number, number, number, number], ImageError> {
  const rounded = roundedParams(operation, [
    ['x', x],
    ['y', y],
    ['width', width],
    ['height', height],
  ]);
  if (!rounded.ok) return rounded;
  if (width <= 0 || height <= 0) {
    return invalid(
      operation,
      width <= 0 ? 'width' : 'height',
      width <= 0 ? width : height,
      'a positive number',
    );
  }
  const [rx = 0, ry = 0, rw = 0, rh = 0] = rounded.value;
  return ok([rx, ry, rw, rh]);
}

function isValidSurface(source: PixelSurface): boolean {
  return (
    source !== null &&
    typeof source === 'object' &&
    Number.isInteger(source.width) &&
    Number.isInteger(source.height) &&
    source.data instanceof Uint8Array &&
    source.data.length === source.width * source.height * 4
  );
}

function writePixel(
  data: Uint8Array,
  width: number,
  x: number,
  y: number,
  color: ArrayLike<number>,
): void {
  if (x < 0 || y < 0 || x >= width) return;
  const offset = (y * width + x) * 4;
  data[offset] = color[0] ?? 0;
  data[offset + 1] = color[1] ?? 0;
  data[offset + 2] = color[2] ?? 0;
  data[offset + 3] = color[3] ?? 0;
}

function nextRandom(state: number): number {
  // xorshift32 is small, deterministic across runtimes, and has no ambient
  // state. The seed is normalized once by noise, so zero remains valid.
  let value = state >>> 0;
  value ^= value << 13;
  value ^= value >>> 17;
  value ^= value << 5;
  return value >>> 0;
}

/** Create a deterministic, image-owned RGBA8 authoring surface. */
export function createPixelSurface(options: PixelSurfaceOptions): Result<PixelSurface, ImageError> {
  const width = positiveDimension('create', 'width', options.width);
  if (!width.ok) return width;
  const height = positiveDimension('create', 'height', options.height);
  if (!height.ok) return height;
  if (
    options.colorSpace !== undefined &&
    options.colorSpace !== 'srgb' &&
    options.colorSpace !== 'linear'
  ) {
    return invalid('create', 'colorSpace', String(options.colorSpace), "'srgb' or 'linear'");
  }
  if (options.mipmap !== undefined && typeof options.mipmap !== 'boolean') {
    return invalid('create', 'mipmap', String(options.mipmap), 'a boolean');
  }
  const w = width.value;
  const h = height.value;
  const data = new Uint8Array(w * h * 4);
  const colorSpace = options.colorSpace ?? 'srgb';
  const mipmap = options.mipmap ?? false;

  return ok({
    width: w,
    height: h,
    colorSpace,
    mipmap,
    data,
    setPixel(x, y, color) {
      const coords = roundedParams('set-pixel', [
        ['x', x],
        ['y', y],
      ]);
      if (!coords.ok) return coords;
      const normalized = colorChannels('set-pixel', color);
      if (!normalized.ok) return normalized;
      writePixel(data, w, coords.value[0] ?? 0, coords.value[1] ?? 0, normalized.value);
      return ok(undefined);
    },
    fillRect(x, y, rectWidth, rectHeight, color) {
      const rect = rectangle('fill-rect', x, y, rectWidth, rectHeight);
      if (!rect.ok) return rect;
      const normalized = colorChannels('fill-rect', color);
      if (!normalized.ok) return normalized;
      const [rx, ry, rw, rh] = rect.value;
      const left = Math.max(0, rx);
      const top = Math.max(0, ry);
      const right = Math.min(w, rx + rw);
      const bottom = Math.min(h, ry + rh);
      for (let row = top; row < bottom; row += 1) {
        for (let column = left; column < right; column += 1) {
          writePixel(data, w, column, row, normalized.value);
        }
      }
      return ok(undefined);
    },
    fillCircle(cx, cy, radius, color) {
      const params = roundedParams('fill-circle', [
        ['cx', cx],
        ['cy', cy],
        ['radius', radius],
      ]);
      if (!params.ok) return params;
      const [centerX = 0, centerY = 0, r = 0] = params.value;
      if (r <= 0) return invalid('fill-circle', 'radius', r, 'a positive number');
      const normalized = colorChannels('fill-circle', color);
      if (!normalized.ok) return normalized;
      const rSq = r * r;
      const left = Math.max(0, centerX - r);
      const right = Math.min(w - 1, centerX + r);
      const top = Math.max(0, centerY - r);
      const bottom = Math.min(h - 1, centerY + r);
      for (let row = top; row <= bottom; row += 1) {
        const dy = row - centerY;
        for (let column = left; column <= right; column += 1) {
          const dx = column - centerX;
          if (dx * dx + dy * dy <= rSq) writePixel(data, w, column, row, normalized.value);
        }
      }
      return ok(undefined);
    },
    blit(source, destinationX, destinationY, sourceRect) {
      const dest = roundedParams('blit', [
        ['destinationX', destinationX],
        ['destinationY', destinationY],
      ]);
      if (!dest.ok) return dest;
      if (!isValidSurface(source))
        return invalid('blit', 'source', 'malformed', 'a valid PixelSurface');
      const rect = rectangle(
        'blit',
        sourceRect?.x ?? 0,
        sourceRect?.y ?? 0,
        sourceRect?.width ?? source.width,
        sourceRect?.height ?? source.height,
      );
      if (!rect.ok) return rect;
      const [sourceX, sourceY, sourceWidth, sourceHeight] = rect.value;
      const dx = (dest.value[0] ?? 0) - sourceX;
      const dy = (dest.value[1] ?? 0) - sourceY;
      const left = Math.max(0, sourceX, -dx);
      const top = Math.max(0, sourceY, -dy);
      const right = Math.min(source.width, sourceX + sourceWidth, w - dx);
      const bottom = Math.min(source.height, sourceY + sourceHeight, h - dy);
      if (right <= left || bottom <= top) return ok(undefined);
      const snapshot = source.data.slice();
      for (let row = top; row < bottom; row += 1) {
        const dstRow = (row + dy) * w;
        const srcRow = row * source.width;
        for (let column = left; column < right; column += 1) {
          const s = (srcRow + column) * 4;
          const d = (dstRow + column + dx) * 4;
          data[d] = snapshot[s] ?? 0;
          data[d + 1] = snapshot[s + 1] ?? 0;
          data[d + 2] = snapshot[s + 2] ?? 0;
          data[d + 3] = snapshot[s + 3] ?? 0;
        }
      }
      return ok(undefined);
    },
    noise(seed, noiseOptions) {
      if (!Number.isFinite(seed)) return invalid('noise', 'seed', String(seed), 'a finite number');
      const min = noiseOptions?.min ?? 0;
      const max = noiseOptions?.max ?? 255;
      const alpha = noiseOptions?.alpha ?? 255;
      const checked = checkByteRange('noise', [
        ['min', min],
        ['max', max],
        ['alpha', alpha],
      ]);
      if (!checked.ok) return checked;
      if (min > max) return invalid('noise', 'min', min, 'a value no greater than max');
      let state = Math.trunc(seed) >>> 0 || 0x6d2b79f5;
      const span = max - min;
      const roundedAlpha = Math.round(alpha);
      for (let index = 0; index < data.length; index += 4) {
        state = nextRandom(state);
        const channel = Math.round(min + (state / 0x100000000) * span);
        data[index] = channel;
        data[index + 1] = channel;
        data[index + 2] = channel;
        data[index + 3] = roundedAlpha;
      }
      return ok(undefined);
    },
    toDecodedImage: () => ({
      bytes: data.slice(),
      width: w,
      height: h,
      mime: 'image/png',
      colorSpace,
      mipmap,
    }),
    toTextureAsset: () => ({
      kind: 'texture',
      shape: { viewDimension: '2d', extent: { width: w, height: h } },
      format: colorSpace === 'srgb' ? 'rgba8unorm-srgb' : 'rgba8unorm',
      data: data.slice(),
      colorSpace,
      mips: mipmap ? { kind: 'generate' } : { kind: 'none' },
    }),
  });
}
