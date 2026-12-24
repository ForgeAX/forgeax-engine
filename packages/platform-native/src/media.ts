// Minimal native media decoding, base64 utility, and VFS asset path resolution.
import type { Result } from '@forgeax/engine-types';
import type { NativeHostSpi } from './spi.js';

const BASE64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const DEFAULT_BUNDLE_MARKERS = ['dist-v8-native-mobile', 'dist-v8-native', 'bundle'] as const;
const DEFAULT_VFS_ASSET_PREFIXES = ['', 'bundle', 'assets'] as const;
const ASSETS_DIR_PREFIX = 'assets/';

export function decodeBase64ToBytes(b64: string): Uint8Array {
  if (typeof globalThis.atob === 'function') {
    const bin = globalThis.atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  const clean = b64.replace(/[\s=]+/g, '');
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let offset = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const c0 = BASE64_CHARS.indexOf(clean[i] ?? 'A');
    const c1 = BASE64_CHARS.indexOf(clean[i + 1] ?? 'A');
    const c2 = i + 2 < clean.length ? BASE64_CHARS.indexOf(clean[i + 2] ?? 'A') : -1;
    const c3 = i + 3 < clean.length ? BASE64_CHARS.indexOf(clean[i + 3] ?? 'A') : -1;
    out[offset++] = (c0 << 2) | (c1 >> 4);
    if (c2 >= 0) out[offset++] = ((c1 & 0x0f) << 4) | (c2 >> 2);
    if (c3 >= 0) out[offset++] = ((c2 & 0x03) << 6) | c3;
  }
  return out.subarray(0, offset);
}

export interface DecodedRgbaImage {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

export type RgbaImageDecoder = (
  bytes: Uint8Array,
) => Result<DecodedRgbaImage, Error> | Promise<Result<DecodedRgbaImage, Error>>;

export class NativeImageBitmap {
  readonly width: number;
  readonly height: number;
  data: Uint8Array;

  constructor(width: number, height: number, data: Uint8Array) {
    this.width = width;
    this.height = height;
    this.data = data;
  }

  close(): void {
    this.data = new Uint8Array(0);
  }
}

function downsampleRgbaBox(
  src: Uint8Array,
  sw: number,
  dw: number,
  dh: number,
  rx: number,
  ry: number,
): Uint8Array {
  const out = new Uint8Array(dw * dh * 4);
  const area = rx * ry;
  for (let y = 0; y < dh; y++) {
    const sy0 = y * ry;
    const dstRow = y * dw * 4;
    for (let x = 0; x < dw; x++) {
      const sx0 = x * rx;
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let ky = 0; ky < ry; ky++) {
        let idx = ((sy0 + ky) * sw + sx0) * 4;
        for (let kx = 0; kx < rx; kx++, idx += 4) {
          r += src[idx] ?? 0;
          g += src[idx + 1] ?? 0;
          b += src[idx + 2] ?? 0;
          a += src[idx + 3] ?? 0;
        }
      }
      const di = dstRow + x * 4;
      out[di] = Math.round(r / area);
      out[di + 1] = Math.round(g / area);
      out[di + 2] = Math.round(b / area);
      out[di + 3] = Math.round(a / area);
    }
  }
  return out;
}

function resampleRgbaBilinear(
  src: Uint8Array,
  sw: number,
  sh: number,
  dw: number,
  dh: number,
): Uint8Array {
  const out = new Uint8Array(dw * dh * 4);
  const scaleX = sw / dw;
  const scaleY = sh / dh;
  for (let y = 0; y < dh; y++) {
    const fy = Math.min(sh - 1, Math.max(0, (y + 0.5) * scaleY - 0.5));
    const y0 = Math.floor(fy);
    const y1 = Math.min(sh - 1, y0 + 1);
    const ty = fy - y0;
    const dstRow = y * dw * 4;
    for (let x = 0; x < dw; x++) {
      const fx = Math.min(sw - 1, Math.max(0, (x + 0.5) * scaleX - 0.5));
      const x0 = Math.floor(fx);
      const x1 = Math.min(sw - 1, x0 + 1);
      const tx = fx - x0;
      const i00 = (y0 * sw + x0) * 4;
      const i10 = (y0 * sw + x1) * 4;
      const i01 = (y1 * sw + x0) * 4;
      const i11 = (y1 * sw + x1) * 4;
      const w00 = (1 - tx) * (1 - ty);
      const w10 = tx * (1 - ty);
      const w01 = (1 - tx) * ty;
      const w11 = tx * ty;
      const di = dstRow + x * 4;
      for (let c = 0; c < 4; c++) {
        out[di + c] = Math.round(
          (src[i00 + c] ?? 0) * w00 +
            (src[i10 + c] ?? 0) * w10 +
            (src[i01 + c] ?? 0) * w01 +
            (src[i11 + c] ?? 0) * w11,
        );
      }
    }
  }
  return out;
}

export function resizeRgbaBitmap(
  src: Uint8Array,
  sw: number,
  sh: number,
  dw: number,
  dh: number,
): Uint8Array {
  if (sw === dw && sh === dh) return src;
  if (sw % dw === 0 && sh % dh === 0) {
    return downsampleRgbaBox(src, sw, dw, dh, sw / dw, sh / dh);
  }
  return resampleRgbaBilinear(src, sw, sh, dw, dh);
}

interface ImageBitmapResizeOptions {
  readonly resizeWidth?: number;
  readonly resizeHeight?: number;
}

async function decodeImageBitmapSource(
  source: unknown,
  decodeRgba: RgbaImageDecoder,
): Promise<DecodedRgbaImage> {
  if (source instanceof Uint8Array || source instanceof ArrayBuffer) {
    const bytes = source instanceof Uint8Array ? source : new Uint8Array(source);
    const decoded = await decodeRgba(bytes);
    if (!decoded.ok) throw decoded.error;
    return decoded.value;
  }
  if (
    source &&
    typeof (source as { arrayBuffer?: () => Promise<ArrayBuffer> }).arrayBuffer === 'function'
  ) {
    const bytes = new Uint8Array(
      await (source as { arrayBuffer: () => Promise<ArrayBuffer> }).arrayBuffer(),
    );
    const decoded = await decodeRgba(bytes);
    if (!decoded.ok) throw decoded.error;
    return decoded.value;
  }
  if (
    source &&
    typeof (source as { data?: Uint8Array | Uint8ClampedArray; width?: number; height?: number })
      .data !== 'undefined'
  ) {
    const rec = source as { width: number; height: number; data: Uint8Array | Uint8ClampedArray };
    const data =
      rec.data instanceof Uint8Array
        ? rec.data
        : new Uint8Array(rec.data.buffer, rec.data.byteOffset, rec.data.byteLength);
    return { width: rec.width, height: rec.height, data };
  }
  if (
    source &&
    typeof (source as { getContext?: (kind: string) => unknown }).getContext === 'function'
  ) {
    const cv = source as {
      getContext: (kind: string) => {
        getImageData?: (
          x: number,
          y: number,
          w: number,
          h: number,
        ) => { data: Uint8Array | Uint8ClampedArray };
      } | null;
      width: number;
      height: number;
    };
    const cw = Math.max(1, Math.floor(Number(cv.width) || 1));
    const ch = Math.max(1, Math.floor(Number(cv.height) || 1));
    const img = cv.getContext('2d')?.getImageData?.(0, 0, cw, ch);
    if (!img) throw new Error('createImageBitmap: failed to read 2d canvas pixels');
    const data =
      img.data instanceof Uint8Array
        ? img.data
        : new Uint8Array(img.data.buffer, img.data.byteOffset, img.data.byteLength);
    return { width: cw, height: ch, data };
  }
  throw new Error('createImageBitmap: unsupported source');
}

export function createNativeImageBitmapFactory(decodeRgba: RgbaImageDecoder) {
  return async function nativeCreateImageBitmap(
    source: unknown,
    ...rest: unknown[]
  ): Promise<NativeImageBitmap> {
    const lastArg = rest.length > 0 ? rest[rest.length - 1] : undefined;
    const opts =
      typeof lastArg === 'object' && lastArg !== null
        ? (lastArg as ImageBitmapResizeOptions)
        : undefined;
    const decoded = await decodeImageBitmapSource(source, decodeRgba);
    let bw = decoded.width;
    let bh = decoded.height;
    let data = decoded.data;
    const reqW =
      typeof opts?.resizeWidth === 'number' && opts.resizeWidth > 0
        ? Math.floor(opts.resizeWidth)
        : 0;
    const reqH =
      typeof opts?.resizeHeight === 'number' && opts.resizeHeight > 0
        ? Math.floor(opts.resizeHeight)
        : 0;
    if ((reqW > 0 || reqH > 0) && bw > 0 && bh > 0) {
      const targetW = reqW > 0 ? reqW : Math.max(1, Math.round(bw * (reqH / bh)));
      const targetH = reqH > 0 ? reqH : Math.max(1, Math.round(bh * (reqW / bw)));
      if (targetW !== bw || targetH !== bh) {
        data = resizeRgbaBitmap(data, bw, bh, targetW, targetH);
        bw = targetW;
        bh = targetH;
      }
    }
    return new NativeImageBitmap(bw, bh, data);
  };
}

export interface NormalizeBundledFileUrlOptions {
  readonly origin: string;
  readonly bundlePathMarkers?: readonly string[];
  readonly rewriteFileUrl?: (strippedPath: string, origin: string) => string | null;
}

export function normalizeBundledFileUrl(
  url: string,
  options: NormalizeBundledFileUrlOptions,
): string {
  if (!url.startsWith('file://')) return url;
  const stripped = url.replace(/^file:\/\//, '').replaceAll('\\', '/');
  const markers = options.bundlePathMarkers ?? DEFAULT_BUNDLE_MARKERS;
  for (const marker of markers) {
    const needle = `/${marker}/`;
    const idx = stripped.indexOf(needle);
    if (idx >= 0) {
      return new URL(`/${stripped.slice(idx + needle.length)}`, options.origin).href;
    }
  }
  const rewritten = options.rewriteFileUrl?.(stripped, options.origin);
  if (rewritten) return rewritten;
  return url;
}

/**
 * Resolves a relative VFS asset path across configured prefixes (`''`, `'bundle'`, `'assets'`),
 * falling back from `'assets/...'` to unprefixed paths when matching staged native bundles.
 */
export function resolveVfsAssetPath(
  spi: Pick<NativeHostSpi, 'assetExists'>,
  relPath: string,
  prefixes: readonly string[] = DEFAULT_VFS_ASSET_PREFIXES,
): string | null {
  const normalized = relPath.replace(/^(?:\.\/|\/)+/, '');
  if (!normalized || normalized.includes('\0') || normalized.includes('\\')) return null;
  for (const seg of normalized.split('/')) {
    if (seg === '..') return null;
  }
  for (const prefix of prefixes) {
    const cleanPrefix = prefix.replace(/\/+$/, '');
    const candidate = cleanPrefix ? `${cleanPrefix}/${normalized}` : normalized;
    if (spi.assetExists(candidate)) return candidate;
  }
  if (normalized.startsWith(ASSETS_DIR_PREFIX) && normalized.length > ASSETS_DIR_PREFIX.length) {
    const stripped = normalized.slice(ASSETS_DIR_PREFIX.length);
    const hasEmptyPrefix = prefixes.some((p) => p.replace(/\/+$/, '') === '');
    for (const prefix of prefixes) {
      const cleanPrefix = prefix.replace(/\/+$/, '');
      if (hasEmptyPrefix && cleanPrefix === 'assets') continue;
      const candidate = cleanPrefix ? `${cleanPrefix}/${stripped}` : stripped;
      if (spi.assetExists(candidate)) return candidate;
    }
  }
  return null;
}

export function readVfsAssetWithFallback(
  spi: Pick<NativeHostSpi, 'assetExists' | 'readAsset'>,
  relPath: string,
  prefixes: readonly string[] = DEFAULT_VFS_ASSET_PREFIXES,
): Uint8Array | null {
  const resolved = resolveVfsAssetPath(spi, relPath, prefixes);
  return resolved ? spi.readAsset(resolved) : null;
}
