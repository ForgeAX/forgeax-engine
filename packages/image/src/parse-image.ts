import type { DecodedImage, ImageColorSpace, ImageError, Result } from '@forgeax/engine-types';
import { err, ok } from '@forgeax/engine-types';
import jpeg from 'jpeg-js';
import UPNG from 'upng-js';
import { imageError } from './errors.js';

export interface ParseImageOptions {
  /**
   * Maximum allowed dimension (width or height). Defaults to 16384 -- the
   * conservative WebGPU `maxTextureDimension2D` floor across desktop +
   * high-end mobile (research F-3 / spec). Test fixtures pass smaller
   * values to exercise the bounds-check code path with tiny fixtures.
   */
  readonly maxDimension?: number;

  /** Optional asset-owned cooked-payload target; source bytes remain unchanged. */
  readonly downscaleMaxDimension?: number;

  /**
   * Sidecar `colorSpace` carried over to the DecodedImage POD. Defaults to
   * 'srgb' (typical baseColor / albedo path; plan-strategy section 2.5).
   */
  readonly colorSpace?: ImageColorSpace;

  /**
   * Sidecar `mipmap` flag carried over to DecodedImage. Defaults to true
   * (auto-generate via runtime mipmap-generator; plan-strategy section 2.6).
   */
  readonly mipmap?: boolean;

  /**
   * Optional source path to embed in error.detail.path (decode-failed /
   * format-unsupported variants). decodeImageFromFile fills this in;
   * in-memory parseImage callers leave it empty.
   */
  readonly path?: string;
}

const DEFAULT_MAX_DIMENSION = 16384;

/** Deterministically downscale tight-packed RGBA pixels with bilinear sampling. */
function downscaleRgba(
  bytes: Uint8Array,
  width: number,
  height: number,
  maxDimension: number,
): { readonly bytes: Uint8Array; readonly width: number; readonly height: number } {
  if (width <= maxDimension && height <= maxDimension) return { bytes, width, height };
  const scale = maxDimension / Math.max(width, height);
  const targetWidth = Math.max(1, Math.round(width * scale));
  const targetHeight = Math.max(1, Math.round(height * scale));
  const output = new Uint8Array(targetWidth * targetHeight * 4);
  for (let y = 0; y < targetHeight; y += 1) {
    const sourceY = ((y + 0.5) * height) / targetHeight - 0.5;
    const y0 = Math.max(0, Math.floor(sourceY));
    const y1 = Math.min(height - 1, y0 + 1);
    const wy = Math.max(0, Math.min(1, sourceY - y0));
    const row0 = y0 * width;
    const row1 = y1 * width;
    for (let x = 0; x < targetWidth; x += 1) {
      const sourceX = ((x + 0.5) * width) / targetWidth - 0.5;
      const x0 = Math.max(0, Math.floor(sourceX));
      const x1 = Math.min(width - 1, x0 + 1);
      const wx = Math.max(0, Math.min(1, sourceX - x0));
      const p00 = (row0 + x0) * 4;
      const p10 = (row0 + x1) * 4;
      const p01 = (row1 + x0) * 4;
      const p11 = (row1 + x1) * 4;
      const out = (y * targetWidth + x) * 4;
      for (let c = 0; c < 4; c += 1) {
        const top = (bytes[p00 + c] ?? 0) * (1 - wx) + (bytes[p10 + c] ?? 0) * wx;
        const bottom = (bytes[p01 + c] ?? 0) * (1 - wx) + (bytes[p11 + c] ?? 0) * wx;
        output[out + c] = Math.round(top * (1 - wy) + bottom * wy);
      }
    }
  }
  return { bytes: output, width: targetWidth, height: targetHeight };
}

/**
 * Pure synchronous image decoder. Translates raw byte stream + mime hint
 * into a tight-packed RGBA `DecodedImage` POD.
 */
export function parseImage(
  bytes: Uint8Array,
  mime: string,
  opts: ParseImageOptions = {},
): Result<DecodedImage, ImageError> {
  const pathField = opts.path !== undefined ? { path: opts.path } : {};
  const decodeFail = (reason: string) =>
    err(imageError({ code: 'image-decode-failed', reason, ...pathField }));

  if (mime !== 'image/png' && mime !== 'image/jpeg') {
    return err(imageError({ code: 'image-format-unsupported', actualMime: mime, ...pathField }));
  }

  let width = 0;
  let height = 0;
  let rgba: Uint8Array;

  try {
    if (mime === 'image/png') {
      const decoded = UPNG.decode(bytes);
      width = decoded.width;
      height = decoded.height;
      const first = UPNG.toRGBA8(decoded)[0];
      if (first === undefined) return decodeFail('UPNG.toRGBA8 returned no frames');
      rgba = new Uint8Array(first);
    } else {
      const decoded = jpeg.decode(bytes, { useTArray: true, formatAsRGBA: true });
      width = decoded.width;
      height = decoded.height;
      rgba = decoded.data;
    }
  } catch (e) {
    return decodeFail(e instanceof Error ? e.message : String(e));
  }

  const downscaleLimit = opts.downscaleMaxDimension;
  if (downscaleLimit !== undefined && Number.isInteger(downscaleLimit) && downscaleLimit > 0) {
    ({ bytes: rgba, width, height } = downscaleRgba(rgba, width, height, downscaleLimit));
  }

  const limit = opts.maxDimension ?? DEFAULT_MAX_DIMENSION;
  if (width > limit || height > limit) {
    return err(
      imageError({
        code: 'image-dimension-out-of-bounds',
        requested: { width, height },
        limit,
      }),
    );
  }

  return ok({
    bytes: rgba,
    width,
    height,
    mime,
    colorSpace: opts.colorSpace ?? 'srgb',
    mipmap: opts.mipmap ?? true,
  });
}
