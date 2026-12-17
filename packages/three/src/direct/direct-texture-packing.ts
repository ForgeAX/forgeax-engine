// Texture payload extraction, compressed mip packing, sampler mapping, and equirect IBL cubemap baking.

import {
  computeEnvPmremMipCount,
  float32ToHalf,
  halfToFloat32,
  type KernelSamplerDesc,
  prefilterEnvironmentCubemapRgb32f,
  TEXTURE_FORMAT_R8_UNORM,
  TEXTURE_FORMAT_R16_FLOAT,
  TEXTURE_FORMAT_R32_FLOAT,
  TEXTURE_FORMAT_RG8_UNORM,
  TEXTURE_FORMAT_RG16_FLOAT,
  TEXTURE_FORMAT_RG32_FLOAT,
  TEXTURE_FORMAT_RGBA8_UNORM,
  TEXTURE_FORMAT_RGBA8_UNORM_SRGB,
  TEXTURE_FORMAT_RGBA16_FLOAT,
  TEXTURE_FORMAT_RGBA32_FLOAT,
  type TextureFormatCode,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import {
  ClampToEdgeWrapping,
  CubeTexture,
  HalfFloatType,
  LinearMipmapNearestFilter,
  MirroredRepeatWrapping,
  NearestFilter,
  NearestMipmapLinearFilter,
  NearestMipmapNearestFilter,
  R11_EAC_Format,
  RED_GREEN_RGTC2_Format,
  RED_RGTC1_Format,
  RedFormat,
  RepeatWrapping,
  RG11_EAC_Format,
  RGB_BPTC_UNSIGNED_Format,
  RGB_ETC2_Format,
  RGB_S3TC_DXT1_Format,
  RGBA_ASTC_4x4_Format,
  RGBA_ASTC_6x6_Format,
  RGBA_BPTC_Format,
  RGBA_ETC2_EAC_Format,
  RGBA_S3TC_DXT1_Format,
  RGBA_S3TC_DXT3_Format,
  RGBA_S3TC_DXT5_Format,
  RGBAFormat,
  RGFormat,
  SRGBColorSpace,
  type Texture,
  UnsignedShort4444Type,
  UnsignedShort5551Type,
} from 'three/src/Three.Core.js';

export interface DirectTextureEntry {
  readonly source: Texture;
  readonly key: string;
  textureId: TextureId;
  version: number;
  external: boolean;
  /** True when the GPU texture was created by `uploadExternalTexturePixels` and must be destroyed on evict/GC. */
  owned?: boolean | undefined;
  isDepthTexture: boolean;
  /** True when the bound GPU depth texture uses Reverse-Z (`z_rev = 1.0 - z_std`). */
  isReverseZDepth?: boolean | undefined;
  mipLevelCount?: number | undefined;
  lastCheckedEpoch: number;
  /**
   * Monotonic binding generation: bumped only on GPU textureId recreate, samplerKey change, or flipY
   * change. Unchanged on in-place `updateTexture` so shared dynamic textures sync once per frame.
   */
  gpuGeneration: number;
  samplerKey?: string | undefined;
  flipY?: boolean | undefined;
}

export interface DirectEnvCubemapEntry {
  readonly key: string;
  readonly textureId: TextureId;
  readonly faceSize?: number | undefined;
  readonly mipCount: number;
  readonly prefiltered: boolean;
  readonly version: number;
  readonly owned: boolean;
}

export interface ResolvedDirectEnvCubemap {
  readonly textureId: TextureId;
  readonly faceSize?: number | undefined;
  readonly mipCount: number;
  readonly prefiltered: boolean;
}

function expandRowToRgba8(
  src: Uint8Array | Uint8ClampedArray,
  out: Uint8Array,
  srcRow: number,
  dstRow: number,
  width: number,
  channels: number,
): void {
  for (let x = 0; x < width; x++) {
    const si = srcRow + x * channels;
    const di = dstRow + x * 4;
    const r = src[si] ?? 0;
    out[di] = r;
    out[di + 1] = channels >= 2 ? (src[si + 1] ?? 0) : r;
    out[di + 2] = channels >= 3 ? (src[si + 2] ?? 0) : r;
    out[di + 3] = channels >= 4 ? (src[si + 3] ?? 255) : 255;
  }
}

function expandDataTextureToRgba8(
  src: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
  format: number,
  flipY: boolean,
): Uint8Array {
  const channels = channelsForThreeFormat(format);
  const expected = width * height * 4;
  if (channels === 4 && src.byteLength >= expected) {
    const view =
      src instanceof Uint8Array && src.byteLength === expected
        ? src
        : new Uint8Array(src.buffer, src.byteOffset, expected);
    return flipY ? flipRowsBytes(view, width, height, 4) : view;
  }
  const out = new Uint8Array(expected);
  for (let y = 0; y < height; y++) {
    const srcY = flipY ? height - 1 - y : y;
    expandRowToRgba8(src, out, srcY * width * channels, y * width * 4, width, channels);
  }
  return out;
}

function isCanvasImageSource(image: unknown): boolean {
  if (typeof HTMLImageElement !== 'undefined' && image instanceof HTMLImageElement) return true;
  if (typeof HTMLCanvasElement !== 'undefined' && image instanceof HTMLCanvasElement) return true;
  if (typeof ImageBitmap !== 'undefined' && image instanceof ImageBitmap) return true;
  if (typeof OffscreenCanvas !== 'undefined' && image instanceof OffscreenCanvas) return true;
  if (typeof HTMLVideoElement !== 'undefined' && image instanceof HTMLVideoElement) return true;
  if (typeof SVGImageElement !== 'undefined' && image instanceof SVGImageElement) return true;
  return false;
}

function readCanvasOrImageToRgba8(
  image: unknown,
  flipY: boolean,
): { readonly width: number; readonly height: number; readonly rgbaBytes: Uint8Array } | undefined {
  if (typeof image !== 'object' || image === null) return undefined;
  const rec = image as {
    width?: number;
    height?: number;
    naturalWidth?: number;
    naturalHeight?: number;
    videoWidth?: number;
    videoHeight?: number;
    getContext?: (kind: string, opts?: unknown) => CanvasRenderingContext2D | null;
  };
  const width = Math.floor(rec.naturalWidth ?? rec.videoWidth ?? rec.width ?? 0);
  const height = Math.floor(rec.naturalHeight ?? rec.videoHeight ?? rec.height ?? 0);
  if (width < 1 || height < 1) return undefined;

  if (typeof rec.getContext === 'function') {
    const ctx = rec.getContext('2d', { willReadFrequently: true });
    if (ctx !== null) {
      const imgData = ctx.getImageData(0, 0, width, height);
      const expected = width * height * 4;
      const raw = new Uint8Array(
        imgData.data.buffer,
        imgData.data.byteOffset,
        Math.min(imgData.data.byteLength, expected),
      );
      if (raw.byteLength === expected) {
        if (flipY) flipRowsBytesInPlace(raw, width, height, 4);
        return { width, height, rgbaBytes: raw };
      }
      return {
        width,
        height,
        rgbaBytes: expandDataTextureToRgba8(raw, width, height, RGBAFormat, flipY),
      };
    }
  }
  if (typeof document !== 'undefined' && isCanvasImageSource(image)) {
    const canvas = document.createElement('canvas');
    try {
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (ctx !== null) {
        if (flipY) {
          ctx.translate(0, height);
          ctx.scale(1, -1);
        }
        ctx.drawImage(image as CanvasImageSource, 0, 0, width, height);
        const imgData = ctx.getImageData(0, 0, width, height);
        return {
          width,
          height,
          rgbaBytes: new Uint8Array(
            imgData.data.buffer,
            imgData.data.byteOffset,
            imgData.data.byteLength,
          ),
        };
      }
    } finally {
      const disposable = canvas as { dispose?: () => void };
      if (typeof disposable.dispose === 'function') {
        disposable.dispose();
      } else {
        canvas.width = 0;
        canvas.height = 0;
      }
    }
  }
  return undefined;
}

const f32View = new Float32Array(1);
const u32View = new Uint32Array(f32View.buffer);

function float32ToFloat16(value: number): number {
  f32View[0] = value;
  const bits = u32View[0] as number;
  const sign = (bits >>> 16) & 0x8000;
  let exp = ((bits >>> 23) & 0xff) - 112;
  let mant = bits & 0x007f_ffff;
  if (exp <= 0) {
    if (exp < -10) return sign;
    mant = (mant | 0x0080_0000) >>> (1 - exp);
    return sign | ((mant + 0x0000_1000) >>> 13);
  }
  if (exp === 0xff - 112) {
    return mant === 0 ? sign | 0x7c00 : sign | 0x7e00;
  }
  mant += 0x0000_1000;
  if ((mant & 0x0080_0000) !== 0) {
    mant = 0;
    exp += 1;
  }
  if (exp > 30) return sign | 0x7c00;
  return sign | (exp << 10) | (mant >>> 13);
}

export interface ExtractedTexturePayload {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
  readonly format: TextureFormatCode;
  readonly arrayLayerCount: number;
  readonly mipLevelCount?: number | undefined;
  readonly generateMips: boolean;
}

function flipRowsBytes(
  src: Uint8Array,
  width: number,
  height: number,
  bytesPerPixel: number,
): Uint8Array {
  const rowBytes = width * bytesPerPixel;
  const out = new Uint8Array(rowBytes * height);
  for (let y = 0; y < height; y++) {
    const srcOff = (height - 1 - y) * rowBytes;
    out.set(src.subarray(srcOff, srcOff + rowBytes), y * rowBytes);
  }
  return out;
}

function flipRowsBytesInPlace(
  buf: Uint8Array,
  width: number,
  height: number,
  bytesPerPixel: number,
): void {
  const rowBytes = width * bytesPerPixel;
  const half = height >>> 1;
  if (rowBytes <= 0 || half <= 0) return;
  const tmp = new Uint8Array(rowBytes);
  for (let y = 0; y < half; y++) {
    const topOff = y * rowBytes;
    const botOff = (height - 1 - y) * rowBytes;
    tmp.set(buf.subarray(topOff, topOff + rowBytes));
    buf.copyWithin(topOff, botOff, botOff + rowBytes);
    buf.set(tmp, botOff);
  }
}

/** Write the live affine UV transform in the kernel's six-scalar layout. */
export function packTextureUvTransform(
  texture: Texture | null | undefined,
  output: number[] | Float32Array,
  offset = 0,
): void {
  if (texture?.matrixAutoUpdate) texture.updateMatrix();
  const elements = texture?.matrix.elements;
  output[offset] = elements?.[0] ?? 1;
  output[offset + 1] = elements?.[1] ?? 0;
  output[offset + 2] = elements?.[3] ?? 0;
  output[offset + 3] = elements?.[4] ?? 1;
  output[offset + 4] = elements?.[6] ?? 0;
  output[offset + 5] = elements?.[7] ?? 0;
}

function channelsForThreeFormat(format: number): number {
  if (format === RedFormat) return 1;
  if (format === RGFormat) return 2;
  return 4;
}

function resolveFloatFormatCode(channels: number, halfFloat: boolean): TextureFormatCode {
  if (channels === 1) return halfFloat ? TEXTURE_FORMAT_R16_FLOAT : TEXTURE_FORMAT_R32_FLOAT;
  if (channels === 2) return halfFloat ? TEXTURE_FORMAT_RG16_FLOAT : TEXTURE_FORMAT_RG32_FLOAT;
  return halfFloat ? TEXTURE_FORMAT_RGBA16_FLOAT : TEXTURE_FORMAT_RGBA32_FLOAT;
}

function resolveUnormFormatCode(channels: number, srgb: boolean): TextureFormatCode {
  if (channels === 1) return TEXTURE_FORMAT_R8_UNORM;
  if (channels === 2) return TEXTURE_FORMAT_RG8_UNORM;
  return srgb ? TEXTURE_FORMAT_RGBA8_UNORM_SRGB : TEXTURE_FORMAT_RGBA8_UNORM;
}

export interface ExtractedCompressedTexture {
  readonly width: number;
  readonly height: number;
  readonly format: GPUTextureFormat;
  readonly mipLevelCount: number;
  readonly arrayLayerCount?: number;
  readonly bytes: Uint8Array;
}

const THREE_COMPRESSED_FORMAT_MAP: Readonly<
  Record<number, readonly [unorm: GPUTextureFormat, srgb: GPUTextureFormat]>
> = {
  [RGBA_BPTC_Format]: ['bc7-rgba-unorm', 'bc7-rgba-unorm-srgb'],
  [RGB_S3TC_DXT1_Format]: ['bc1-rgba-unorm', 'bc1-rgba-unorm-srgb'],
  [RGBA_S3TC_DXT1_Format]: ['bc1-rgba-unorm', 'bc1-rgba-unorm-srgb'],
  [RGBA_S3TC_DXT3_Format]: ['bc2-rgba-unorm', 'bc2-rgba-unorm-srgb'],
  [RGBA_S3TC_DXT5_Format]: ['bc3-rgba-unorm', 'bc3-rgba-unorm-srgb'],
  [RGBA_ASTC_4x4_Format]: ['astc-4x4-unorm', 'astc-4x4-unorm-srgb'],
  [RGBA_ASTC_6x6_Format]: ['astc-6x6-unorm', 'astc-6x6-unorm-srgb'],
  [RGB_ETC2_Format]: ['etc2-rgb8unorm', 'etc2-rgb8unorm-srgb'],
  [RGBA_ETC2_EAC_Format]: ['etc2-rgba8unorm', 'etc2-rgba8unorm-srgb'],
  [R11_EAC_Format]: ['eac-r11unorm', 'eac-r11unorm'],
  [RG11_EAC_Format]: ['eac-rg11unorm', 'eac-rg11unorm'],
  [RED_GREEN_RGTC2_Format]: ['bc5-rg-unorm', 'bc5-rg-unorm'],
  [RED_RGTC1_Format]: ['bc4-r-unorm', 'bc4-r-unorm'],
  [RGB_BPTC_UNSIGNED_Format]: ['bc6h-rgb-ufloat', 'bc6h-rgb-ufloat'],
};

function mapThreeCompressedFormatToGpu(
  threeFormat: number,
  srgb: boolean,
): GPUTextureFormat | undefined {
  const pair = THREE_COMPRESSED_FORMAT_MAP[threeFormat];
  return pair === undefined ? undefined : srgb ? pair[1] : pair[0];
}

function collectCompressedMipSlices(
  mips: readonly { data?: ArrayBufferView; width?: number; height?: number }[],
): { readonly slices: readonly Uint8Array[]; readonly totalBytes: number } {
  let totalBytes = 0;
  const slices: Uint8Array[] = [];
  for (const mip of mips) {
    const view = mip?.data;
    if (!view || view.byteLength === 0) break;
    const u8 =
      view instanceof Uint8Array
        ? view
        : new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
    slices.push(u8);
    totalBytes += u8.byteLength;
  }
  return { slices, totalBytes };
}

function packCompressedMipSlices(
  slices: readonly Uint8Array[],
  totalBytes: number,
): Uint8Array | undefined {
  // Zero-copy fast path when mip slices are already contiguous subarrays of one ArrayBuffer
  // (as produced by `@forgeax/engine-codec`'s `transcodeKtx2Packed`).
  const first = slices[0];
  if (first === undefined) return undefined;
  let contiguous = true;
  let expectedOffset = first.byteOffset + first.byteLength;
  for (let i = 1; i < slices.length; i++) {
    const s = slices[i];
    if (s === undefined || s.buffer !== first.buffer || s.byteOffset !== expectedOffset) {
      contiguous = false;
      break;
    }
    expectedOffset += s.byteLength;
  }
  if (contiguous) {
    return new Uint8Array(first.buffer, first.byteOffset, totalBytes);
  }
  const packed = new Uint8Array(totalBytes);
  let offset = 0;
  for (const s of slices) {
    packed.set(s, offset);
    offset += s.byteLength;
  }
  return packed;
}

export function extractCompressedTexture(texture: Texture): ExtractedCompressedTexture | undefined {
  const texRec = texture as {
    isCompressedTexture?: boolean;
    isCompressedArrayTexture?: boolean;
  };
  const isCompressed =
    texRec.isCompressedTexture === true || texRec.isCompressedArrayTexture === true;
  if (!isCompressed) return undefined;
  const gpuFormat = mapThreeCompressedFormatToGpu(
    Number(texture.format),
    texture.colorSpace === SRGBColorSpace,
  );
  if (gpuFormat === undefined) return undefined;
  const mips = texture.mipmaps as readonly {
    data?: ArrayBufferView;
    width?: number;
    height?: number;
  }[];
  if (!Array.isArray(mips) || mips.length === 0) return undefined;
  const baseMip = mips[0];
  const img = texture.image as
    | { width?: number; height?: number; depth?: number }
    | null
    | undefined;
  const width = Math.floor(baseMip?.width ?? img?.width ?? 0);
  const height = Math.floor(baseMip?.height ?? img?.height ?? 0);
  if (width < 1 || height < 1) return undefined;
  const rawDepth = typeof img?.depth === 'number' ? Math.floor(img.depth) : 0;
  const arrayLayerCount =
    texRec.isCompressedArrayTexture === true || rawDepth > 1 ? Math.max(1, rawDepth) : undefined;

  const { slices, totalBytes } = collectCompressedMipSlices(mips);
  if (slices.length === 0 || totalBytes === 0) return undefined;
  const packed = packCompressedMipSlices(slices, totalBytes);
  if (packed === undefined) return undefined;
  return {
    width,
    height,
    format: gpuFormat,
    mipLevelCount: slices.length,
    ...(arrayLayerCount === undefined ? {} : { arrayLayerCount }),
    bytes: packed,
  };
}

function encodeDataMipLevel(
  raw: ArrayBufferView,
  w: number,
  h: number,
  channels: number,
  flipY: boolean,
): Uint8Array | undefined {
  if (raw instanceof Uint8Array || raw instanceof Uint8ClampedArray) {
    const needed = w * h * channels;
    const u8 = new Uint8Array(raw.buffer, raw.byteOffset, Math.min(raw.byteLength, needed));
    return flipY ? flipRowsBytes(u8, w, h, channels) : u8;
  }
  if (raw instanceof Uint16Array) {
    const bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
    return flipY ? flipRowsBytes(bytes, w, h, channels * 2) : bytes;
  }
  if (raw instanceof Float32Array) {
    const f16 = new Uint16Array(w * h * channels);
    const count = Math.min(f16.length, raw.length);
    for (let i = 0; i < count; i++) {
      f16[i] = float32ToFloat16(raw[i] as number);
    }
    const bytes = new Uint8Array(f16.buffer, f16.byteOffset, f16.byteLength);
    return flipY ? flipRowsBytes(bytes, w, h, channels * 2) : bytes;
  }
  return undefined;
}

function packAuthoredDataMipmaps(
  texture: Texture,
  channels: number,
  format: TextureFormatCode,
): ExtractedTexturePayload | undefined {
  const mips = texture.mipmaps as readonly {
    width?: number;
    height?: number;
    data?: ArrayBufferView;
  }[];
  if (!Array.isArray(mips) || mips.length <= 1) return undefined;
  const level0 = mips[0];
  const baseW = Math.floor(level0?.width ?? 0);
  const baseH = Math.floor(level0?.height ?? 0);
  if (baseW < 1 || baseH < 1) return undefined;
  const slices: Uint8Array[] = [];
  let totalBytes = 0;
  for (let i = 0; i < mips.length; i++) {
    const mip = mips[i];
    const mw = Math.floor(mip?.width ?? 0);
    const mh = Math.floor(mip?.height ?? 0);
    const expW = Math.max(1, baseW >> i);
    const expH = Math.max(1, baseH >> i);
    if (mip?.data === undefined || mw !== expW || mh !== expH) break;
    const encoded = encodeDataMipLevel(mip.data, mw, mh, channels, texture.flipY);
    if (encoded === undefined) break;
    slices.push(encoded);
    totalBytes += encoded.byteLength;
  }
  if (slices.length <= 1) return undefined;
  const packed = new Uint8Array(totalBytes);
  let off = 0;
  for (const slice of slices) {
    packed.set(slice, off);
    off += slice.byteLength;
  }
  return {
    width: baseW,
    height: baseH,
    data: packed,
    format,
    arrayLayerCount: 1,
    mipLevelCount: slices.length,
    generateMips: false,
  };
}

function unpackPacked16ToRgba8(
  raw: Uint16Array,
  w: number,
  h: number,
  type: number,
  flipY: boolean,
): Uint8Array | undefined {
  if (raw.length < w * h) return undefined;
  const out = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    const srcRow = (flipY ? h - 1 - y : y) * w;
    const dstRow = y * w * 4;
    if (type === UnsignedShort4444Type) {
      for (let x = 0; x < w; x++) {
        const v = raw[srcRow + x] as number;
        const j = dstRow + x * 4;
        out[j] = ((v >>> 12) & 0xf) * 17;
        out[j + 1] = ((v >>> 8) & 0xf) * 17;
        out[j + 2] = ((v >>> 4) & 0xf) * 17;
        out[j + 3] = (v & 0xf) * 17;
      }
    } else if (type === UnsignedShort5551Type) {
      for (let x = 0; x < w; x++) {
        const v = raw[srcRow + x] as number;
        const j = dstRow + x * 4;
        const r = (v >>> 11) & 0x1f;
        const g = (v >>> 6) & 0x1f;
        const b = (v >>> 1) & 0x1f;
        out[j] = (r << 3) | (r >>> 2);
        out[j + 1] = (g << 3) | (g >>> 2);
        out[j + 2] = (b << 3) | (b >>> 2);
        out[j + 3] = (v & 1) !== 0 ? 255 : 0;
      }
    } else {
      return undefined;
    }
  }
  return out;
}

function resolveTypedDataTextureFormat(
  raw: ArrayBufferView,
  channels: number,
  srgb: boolean,
): TextureFormatCode | undefined {
  if (raw instanceof Uint8Array || raw instanceof Uint8ClampedArray) {
    return resolveUnormFormatCode(channels, srgb);
  }
  if (raw instanceof Uint16Array || raw instanceof Float32Array) {
    return resolveFloatFormatCode(channels, true);
  }
  return undefined;
}

function sliceTypedDataLayer(
  raw: ArrayBufferView,
  byteOff: number,
  elemPerLayer: number,
): ArrayBufferView {
  if (raw instanceof Float32Array) return new Float32Array(raw.buffer, byteOff, elemPerLayer);
  if (raw instanceof Uint16Array) return new Uint16Array(raw.buffer, byteOff, elemPerLayer);
  return new Uint8Array(raw.buffer, byteOff, elemPerLayer);
}

function packDataArrayTextureLayers(
  raw: ArrayBufferView,
  w: number,
  h: number,
  channels: number,
  arrayLayers: number,
  flipY: boolean,
  format: TextureFormatCode,
  generateMips: boolean,
): ExtractedTexturePayload | undefined {
  const elemPerLayer = w * h * channels;
  const bpe = raw instanceof Float32Array ? 4 : raw instanceof Uint16Array ? 2 : 1;
  if (raw.byteLength < elemPerLayer * arrayLayers * bpe) return undefined;
  const outBpe = raw instanceof Float32Array ? 2 : bpe;
  const dstLayerBytes = elemPerLayer * outBpe;
  const combined = new Uint8Array(dstLayerBytes * arrayLayers);
  for (let layer = 0; layer < arrayLayers; layer++) {
    const byteOff = raw.byteOffset + layer * elemPerLayer * bpe;
    const layerView = sliceTypedDataLayer(raw, byteOff, elemPerLayer);
    const encoded = encodeDataMipLevel(layerView, w, h, channels, flipY);
    if (encoded === undefined || encoded.byteLength < dstLayerBytes) return undefined;
    combined.set(encoded.subarray(0, dstLayerBytes), layer * dstLayerBytes);
  }
  return {
    width: w,
    height: h,
    data: combined,
    format,
    arrayLayerCount: arrayLayers,
    generateMips,
  };
}

function extractTypedDataTexture(
  texture: Texture,
  w: number,
  h: number,
  raw: ArrayBufferView,
  depth = 1,
): ExtractedTexturePayload | undefined {
  const srgb = texture.colorSpace === SRGBColorSpace;
  const arrayLayers = Math.max(1, Math.floor(depth));
  const wantMips = texture.generateMipmaps !== false && (w > 1 || h > 1);
  if (
    arrayLayers === 1 &&
    raw instanceof Uint16Array &&
    (texture.type === UnsignedShort4444Type || texture.type === UnsignedShort5551Type)
  ) {
    const data = unpackPacked16ToRgba8(raw, w, h, Number(texture.type), texture.flipY);
    if (data === undefined) return undefined;
    // WebGL2 RGBA4 / RGB5_A1 have no sRGB internal format, so match linear UNORM upload semantics.
    return {
      width: w,
      height: h,
      data,
      format: TEXTURE_FORMAT_RGBA8_UNORM,
      arrayLayerCount: 1,
      generateMips: wantMips,
    };
  }
  const channels = channelsForThreeFormat(Number(texture.format));
  const format = resolveTypedDataTextureFormat(raw, channels, srgb);
  if (format === undefined) return undefined;
  const generateMips =
    raw instanceof Float32Array ? wantMips && texture.type !== HalfFloatType : wantMips;
  if (arrayLayers > 1) {
    return packDataArrayTextureLayers(
      raw,
      w,
      h,
      channels,
      arrayLayers,
      texture.flipY,
      format,
      generateMips,
    );
  }
  const authoredMips = packAuthoredDataMipmaps(texture, channels, format);
  if (authoredMips !== undefined) return authoredMips;
  const data = encodeDataMipLevel(raw, w, h, channels, texture.flipY);
  if (data === undefined) return undefined;
  return {
    width: w,
    height: h,
    data,
    format,
    arrayLayerCount: 1,
    generateMips,
  };
}

function readCubeFaceToRgba8(
  face: unknown,
): { readonly width: number; readonly height: number; readonly rgbaBytes: Uint8Array } | undefined {
  if (typeof face === 'object' && face !== null) {
    const rec = face as { width?: number; height?: number; data?: unknown };
    if (rec.data instanceof Uint8Array || rec.data instanceof Uint8ClampedArray) {
      const width = Math.floor(rec.width ?? 0);
      const height = Math.floor(rec.height ?? 0);
      if (width >= 1 && height >= 1) {
        return {
          width,
          height,
          rgbaBytes: expandDataTextureToRgba8(rec.data, width, height, RGBAFormat, false),
        };
      }
    }
  }
  return readCanvasOrImageToRgba8(face, false);
}

function extractCubeTexturePayload(texture: Texture): ExtractedTexturePayload | undefined {
  const images = texture.image as unknown;
  if (!Array.isArray(images) || images.length !== 6) return undefined;
  const faces: Uint8Array[] = [];
  let width = 0;
  let height = 0;
  for (let f = 0; f < 6; f++) {
    const face = readCubeFaceToRgba8(images[f]);
    if (face === undefined) return undefined;
    if (f === 0) {
      width = face.width;
      height = face.height;
    } else if (face.width !== width || face.height !== height) {
      return undefined;
    }
    faces.push(face.rgbaBytes);
  }
  const layerBytes = width * height * 4;
  const combined = new Uint8Array(layerBytes * 6);
  for (let f = 0; f < 6; f++) {
    combined.set(faces[f] as Uint8Array, f * layerBytes);
  }
  return {
    width,
    height,
    data: combined,
    format:
      texture.colorSpace === SRGBColorSpace
        ? TEXTURE_FORMAT_RGBA8_UNORM_SRGB
        : TEXTURE_FORMAT_RGBA8_UNORM,
    arrayLayerCount: 6,
    generateMips: width > 1 && height > 1,
  };
}

export function extractTexturePayload(texture: Texture): ExtractedTexturePayload | undefined {
  if (texture instanceof CubeTexture) {
    return extractCubeTexturePayload(texture);
  }
  const image = texture.image as
    | { width?: number; height?: number; depth?: number; data?: ArrayBufferView }
    | null
    | undefined;
  if (image == null) return undefined;
  if (image.data !== undefined) {
    const w = Math.floor(image.width ?? 0);
    const h = Math.floor(image.height ?? 0);
    if (w < 1 || h < 1) return undefined;
    const isArrayTex =
      (texture as unknown as { isDataArrayTexture?: boolean }).isDataArrayTexture === true;
    const d =
      isArrayTex && typeof image.depth === 'number' && image.depth > 1
        ? Math.floor(image.depth)
        : 1;
    return extractTypedDataTexture(texture, w, h, image.data, d);
  }
  const decoded = readCanvasOrImageToRgba8(image, texture.flipY);
  if (decoded === undefined) return undefined;
  return {
    width: decoded.width,
    height: decoded.height,
    data: decoded.rgbaBytes,
    format:
      texture.colorSpace === SRGBColorSpace
        ? TEXTURE_FORMAT_RGBA8_UNORM_SRGB
        : TEXTURE_FORMAT_RGBA8_UNORM,
    arrayLayerCount: 1,
    generateMips: texture.generateMipmaps !== false && decoded.width > 1 && decoded.height > 1,
  };
}

function mapThreeAddressMode(wrap: number): 'repeat' | 'mirror-repeat' | 'clamp-to-edge' {
  if (wrap === RepeatWrapping) return 'repeat';
  if (wrap === MirroredRepeatWrapping) return 'mirror-repeat';
  if (wrap === ClampToEdgeWrapping) return 'clamp-to-edge';
  return 'clamp-to-edge';
}

function mapThreeFilterMode(filter: number): 'nearest' | 'linear' {
  if (
    filter === NearestFilter ||
    filter === NearestMipmapNearestFilter ||
    filter === NearestMipmapLinearFilter
  ) {
    return 'nearest';
  }
  return 'linear';
}

function mapThreeMipmapFilterMode(filter: number): 'nearest' | 'linear' {
  if (
    filter === NearestFilter ||
    filter === NearestMipmapNearestFilter ||
    filter === LinearMipmapNearestFilter
  ) {
    return 'nearest';
  }
  return 'linear';
}

export function buildSamplerSpecForTexture(texture: Texture): {
  readonly key: string;
  readonly desc: KernelSamplerDesc;
} {
  const addressModeU = mapThreeAddressMode(Number(texture.wrapS));
  const addressModeV = mapThreeAddressMode(Number(texture.wrapT));
  const magFilter = mapThreeFilterMode(Number(texture.magFilter));
  const minFilter = mapThreeFilterMode(Number(texture.minFilter));
  const mipmapFilter = mapThreeMipmapFilterMode(Number(texture.minFilter));
  const rawAniso = Math.floor(Number(texture.anisotropy) || 1);
  const maxAnisotropy =
    magFilter === 'linear' && minFilter === 'linear' && mipmapFilter === 'linear'
      ? Math.max(1, Math.min(16, rawAniso))
      : 1;
  const key =
    maxAnisotropy > 1
      ? `three-smp:${addressModeU}:${addressModeV}:${magFilter}:${minFilter}:${mipmapFilter}:a${maxAnisotropy}`
      : `three-smp:${addressModeU}:${addressModeV}:${magFilter}:${minFilter}:${mipmapFilter}`;
  return {
    key,
    desc: {
      addressModeU,
      addressModeV,
      addressModeW: 'clamp-to-edge',
      magFilter,
      minFilter,
      mipmapFilter,
      ...(maxAnisotropy > 1 ? { maxAnisotropy } : {}),
      label: key,
    },
  };
}

let srgbU8ToLinearLut: Float32Array | undefined;

function getSrgbU8ToLinearLut(): Float32Array {
  if (srgbU8ToLinearLut !== undefined) return srgbU8ToLinearLut;
  const lut = new Float32Array(256);
  for (let i = 0; i < 256; i++) {
    const s = i / 255;
    lut[i] = s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  }
  srgbU8ToLinearLut = lut;
  return lut;
}

function writeEquirectFaceDir(face: number, u: number, v: number, out: Float64Array): void {
  if (face === 0) {
    out[0] = 1;
    out[1] = -v;
    out[2] = -u;
  } else if (face === 1) {
    out[0] = -1;
    out[1] = -v;
    out[2] = u;
  } else if (face === 2) {
    out[0] = u;
    out[1] = 1;
    out[2] = v;
  } else if (face === 3) {
    out[0] = u;
    out[1] = -1;
    out[2] = -v;
  } else if (face === 4) {
    out[0] = u;
    out[1] = -v;
    out[2] = 1;
  } else {
    out[0] = -u;
    out[1] = -v;
    out[2] = -1;
  }
}

const SUPERSAMPLE_OFFSETS = [-0.25, 0.25] as const;

function sampleEquirectBilinearFloat(
  srcData: Float32Array | Uint16Array,
  srcW: number,
  srcH: number,
  channels: number,
  isHalfFloat: boolean,
  eu: number,
  ev: number,
  out: Float64Array,
): void {
  const maxY = srcH - 1;
  const fx = eu * srcW - 0.5;
  const fy = ev * srcH - 0.5;
  const ix = Math.floor(fx);
  const iy = Math.floor(fy);
  const tx = fx - ix;
  const ty = fy < 0 ? 0 : fy > maxY ? 0 : fy - iy;
  const x0 = ((ix % srcW) + srcW) % srcW;
  const x1 = x0 + 1 < srcW ? x0 + 1 : 0;
  const y0 = iy < 0 ? 0 : iy > maxY ? maxY : iy;
  const y1 = y0 < maxY ? y0 + 1 : maxY;
  const itx = 1 - tx;
  const ity = 1 - ty;
  const w00 = itx * ity;
  const w10 = tx * ity;
  const w01 = itx * ty;
  const w11 = tx * ty;
  const i00 = (y0 * srcW + x0) * channels;
  const i10 = (y0 * srcW + x1) * channels;
  const i01 = (y1 * srcW + x0) * channels;
  const i11 = (y1 * srcW + x1) * channels;
  if (isHalfFloat) {
    const r =
      halfToFloat32(srcData[i00] as number) * w00 +
      halfToFloat32(srcData[i10] as number) * w10 +
      halfToFloat32(srcData[i01] as number) * w01 +
      halfToFloat32(srcData[i11] as number) * w11;
    out[0] = r;
    out[1] =
      channels >= 2
        ? halfToFloat32(srcData[i00 + 1] as number) * w00 +
          halfToFloat32(srcData[i10 + 1] as number) * w10 +
          halfToFloat32(srcData[i01 + 1] as number) * w01 +
          halfToFloat32(srcData[i11 + 1] as number) * w11
        : r;
    out[2] =
      channels >= 3
        ? halfToFloat32(srcData[i00 + 2] as number) * w00 +
          halfToFloat32(srcData[i10 + 2] as number) * w10 +
          halfToFloat32(srcData[i01 + 2] as number) * w01 +
          halfToFloat32(srcData[i11 + 2] as number) * w11
        : r;
    return;
  }
  const r =
    (srcData[i00] as number) * w00 +
    (srcData[i10] as number) * w10 +
    (srcData[i01] as number) * w01 +
    (srcData[i11] as number) * w11;
  out[0] = r;
  out[1] =
    channels >= 2
      ? (srcData[i00 + 1] as number) * w00 +
        (srcData[i10 + 1] as number) * w10 +
        (srcData[i01 + 1] as number) * w01 +
        (srcData[i11 + 1] as number) * w11
      : r;
  out[2] =
    channels >= 3
      ? (srcData[i00 + 2] as number) * w00 +
        (srcData[i10 + 2] as number) * w10 +
        (srcData[i01 + 2] as number) * w01 +
        (srcData[i11 + 2] as number) * w11
      : r;
}

function bilerpU8Channel(
  srcData: ArrayLike<number>,
  i00: number,
  i10: number,
  i01: number,
  i11: number,
  w00: number,
  w10: number,
  w01: number,
  w11: number,
  srgbLut: Float32Array | undefined,
): number {
  const v00 = (srcData[i00] as number) & 0xff;
  const v10 = (srcData[i10] as number) & 0xff;
  const v01 = (srcData[i01] as number) & 0xff;
  const v11 = (srcData[i11] as number) & 0xff;
  if (srgbLut !== undefined) {
    return (
      (srgbLut[v00] as number) * w00 +
      (srgbLut[v10] as number) * w10 +
      (srgbLut[v01] as number) * w01 +
      (srgbLut[v11] as number) * w11
    );
  }
  return (v00 * w00 + v10 * w10 + v01 * w01 + v11 * w11) * (1 / 255);
}

function sampleEquirectBilinearU8(
  srcData: ArrayLike<number>,
  srcW: number,
  srcH: number,
  channels: number,
  srgbLut: Float32Array | undefined,
  eu: number,
  ev: number,
  out: Float64Array,
): void {
  const maxY = srcH - 1;
  const fx = eu * srcW - 0.5;
  const fy = ev * srcH - 0.5;
  const ix = Math.floor(fx);
  const iy = Math.floor(fy);
  const tx = fx - ix;
  const ty = fy < 0 ? 0 : fy > maxY ? 0 : fy - iy;
  const x0 = ((ix % srcW) + srcW) % srcW;
  const x1 = x0 + 1 < srcW ? x0 + 1 : 0;
  const y0 = iy < 0 ? 0 : iy > maxY ? maxY : iy;
  const y1 = y0 < maxY ? y0 + 1 : maxY;
  const itx = 1 - tx;
  const ity = 1 - ty;
  const w00 = itx * ity;
  const w10 = tx * ity;
  const w01 = itx * ty;
  const w11 = tx * ty;
  const i00 = (y0 * srcW + x0) * channels;
  const i10 = (y0 * srcW + x1) * channels;
  const i01 = (y1 * srcW + x0) * channels;
  const i11 = (y1 * srcW + x1) * channels;
  const r = bilerpU8Channel(srcData, i00, i10, i01, i11, w00, w10, w01, w11, srgbLut);
  out[0] = r;
  out[1] =
    channels >= 2
      ? bilerpU8Channel(srcData, i00 + 1, i10 + 1, i01 + 1, i11 + 1, w00, w10, w01, w11, srgbLut)
      : r;
  out[2] =
    channels >= 3
      ? bilerpU8Channel(srcData, i00 + 2, i10 + 2, i01 + 2, i11 + 2, w00, w10, w01, w11, srgbLut)
      : r;
}

function bakeEquirectToCubemapRgb32f(
  srcData: Float32Array | Uint16Array,
  srcW: number,
  srcH: number,
  isHalfFloat: boolean,
  faceSize: number,
  flipY: boolean,
): Float32Array {
  const channels = Math.max(1, Math.min(4, Math.floor(srcData.length / Math.max(1, srcW * srcH))));
  const out = new Float32Array(6 * faceSize * faceSize * 3);
  const invSize = 2 / faceSize;
  const inv2Pi = 1 / (Math.PI * 2);
  const invPi = 1 / Math.PI;
  const supersample = srcW >= faceSize * 6;
  const dir = new Float64Array(3);
  const rgb = new Float64Array(3);
  for (let face = 0; face < 6; face++) {
    const faceBase = face * faceSize * faceSize * 3;
    for (let y = 0; y < faceSize; y++) {
      const rowBase = faceBase + y * faceSize * 3;
      for (let x = 0; x < faceSize; x++) {
        const dIdx = rowBase + x * 3;
        if (!supersample) {
          writeEquirectFaceDir(face, (x + 0.5) * invSize - 1, (y + 0.5) * invSize - 1, dir);
          const dx = dir[0] as number;
          const dy = dir[1] as number;
          const dz = dir[2] as number;
          const invLen = 1 / Math.sqrt(dx * dx + dy * dy + dz * dz);
          const eu = Math.atan2(dz * invLen, dx * invLen) * inv2Pi + 0.5;
          const ny = dy * invLen;
          const evRaw = Math.acos(ny < -1 ? -1 : ny > 1 ? 1 : ny) * invPi;
          sampleEquirectBilinearFloat(
            srcData,
            srcW,
            srcH,
            channels,
            isHalfFloat,
            eu,
            flipY ? evRaw : 1 - evRaw,
            rgb,
          );
          out[dIdx] = rgb[0] as number;
          out[dIdx + 1] = rgb[1] as number;
          out[dIdx + 2] = rgb[2] as number;
        } else {
          let sr = 0;
          let sg = 0;
          let sb = 0;
          for (let oy = 0; oy < 2; oy++) {
            const v = (y + 0.5 + (SUPERSAMPLE_OFFSETS[oy] as number)) * invSize - 1;
            for (let ox = 0; ox < 2; ox++) {
              const u = (x + 0.5 + (SUPERSAMPLE_OFFSETS[ox] as number)) * invSize - 1;
              writeEquirectFaceDir(face, u, v, dir);
              const dx = dir[0] as number;
              const dy = dir[1] as number;
              const dz = dir[2] as number;
              const invLen = 1 / Math.sqrt(dx * dx + dy * dy + dz * dz);
              const eu = Math.atan2(dz * invLen, dx * invLen) * inv2Pi + 0.5;
              const ny = dy * invLen;
              const evRaw = Math.acos(ny < -1 ? -1 : ny > 1 ? 1 : ny) * invPi;
              sampleEquirectBilinearFloat(
                srcData,
                srcW,
                srcH,
                channels,
                isHalfFloat,
                eu,
                flipY ? evRaw : 1 - evRaw,
                rgb,
              );
              sr += rgb[0] as number;
              sg += rgb[1] as number;
              sb += rgb[2] as number;
            }
          }
          out[dIdx] = sr * 0.25;
          out[dIdx + 1] = sg * 0.25;
          out[dIdx + 2] = sb * 0.25;
        }
      }
    }
  }
  return out;
}

function bakeEquirectU8ToCubemapRgb32f(
  srcData: ArrayLike<number>,
  srcW: number,
  srcH: number,
  faceSize: number,
  flipY: boolean,
  isSrgb: boolean,
): Float32Array {
  const channels = Math.max(1, Math.min(4, Math.floor(srcData.length / Math.max(1, srcW * srcH))));
  const out = new Float32Array(6 * faceSize * faceSize * 3);
  const invSize = 2 / faceSize;
  const inv2Pi = 1 / (Math.PI * 2);
  const invPi = 1 / Math.PI;
  const srgbLut = isSrgb ? getSrgbU8ToLinearLut() : undefined;
  const supersample = srcW >= faceSize * 6;
  const dir = new Float64Array(3);
  const rgb = new Float64Array(3);
  for (let face = 0; face < 6; face++) {
    const faceBase = face * faceSize * faceSize * 3;
    for (let y = 0; y < faceSize; y++) {
      const rowBase = faceBase + y * faceSize * 3;
      for (let x = 0; x < faceSize; x++) {
        const dIdx = rowBase + x * 3;
        if (!supersample) {
          writeEquirectFaceDir(face, (x + 0.5) * invSize - 1, (y + 0.5) * invSize - 1, dir);
          const dx = dir[0] as number;
          const dy = dir[1] as number;
          const dz = dir[2] as number;
          const invLen = 1 / Math.sqrt(dx * dx + dy * dy + dz * dz);
          const eu = Math.atan2(dz * invLen, dx * invLen) * inv2Pi + 0.5;
          const ny = dy * invLen;
          const evRaw = Math.acos(ny < -1 ? -1 : ny > 1 ? 1 : ny) * invPi;
          sampleEquirectBilinearU8(
            srcData,
            srcW,
            srcH,
            channels,
            srgbLut,
            eu,
            flipY ? evRaw : 1 - evRaw,
            rgb,
          );
          out[dIdx] = rgb[0] as number;
          out[dIdx + 1] = rgb[1] as number;
          out[dIdx + 2] = rgb[2] as number;
        } else {
          let sr = 0;
          let sg = 0;
          let sb = 0;
          for (let oy = 0; oy < 2; oy++) {
            const v = (y + 0.5 + (SUPERSAMPLE_OFFSETS[oy] as number)) * invSize - 1;
            for (let ox = 0; ox < 2; ox++) {
              const u = (x + 0.5 + (SUPERSAMPLE_OFFSETS[ox] as number)) * invSize - 1;
              writeEquirectFaceDir(face, u, v, dir);
              const dx = dir[0] as number;
              const dy = dir[1] as number;
              const dz = dir[2] as number;
              const invLen = 1 / Math.sqrt(dx * dx + dy * dy + dz * dz);
              const eu = Math.atan2(dz * invLen, dx * invLen) * inv2Pi + 0.5;
              const ny = dy * invLen;
              const evRaw = Math.acos(ny < -1 ? -1 : ny > 1 ? 1 : ny) * invPi;
              sampleEquirectBilinearU8(
                srcData,
                srcW,
                srcH,
                channels,
                srgbLut,
                eu,
                flipY ? evRaw : 1 - evRaw,
                rgb,
              );
              sr += rgb[0] as number;
              sg += rgb[1] as number;
              sb += rgb[2] as number;
            }
          }
          out[dIdx] = sr * 0.25;
          out[dIdx + 1] = sg * 0.25;
          out[dIdx + 2] = sb * 0.25;
        }
      }
    }
  }
  return out;
}

function upsampleCubemapBilinearRgb32f(
  src: Float32Array,
  srcDim: number,
  dstDim: number,
): Float32Array {
  const out = new Float32Array(6 * dstDim * dstDim * 3);
  const scale = srcDim / dstDim;
  const maxIdx = srcDim - 1;
  for (let face = 0; face < 6; face++) {
    const srcFace = face * srcDim * srcDim * 3;
    const dstFace = face * dstDim * dstDim * 3;
    for (let y = 0; y < dstDim; y++) {
      const fy = (y + 0.5) * scale - 0.5;
      const iy = Math.floor(fy);
      const y0 = iy < 0 ? 0 : iy > maxIdx ? maxIdx : iy;
      const y1 = y0 < maxIdx ? y0 + 1 : maxIdx;
      const ty = fy < 0 ? 0 : fy > maxIdx ? 0 : fy - iy;
      const ity = 1 - ty;
      const row0 = srcFace + y0 * srcDim * 3;
      const row1 = srcFace + y1 * srcDim * 3;
      const dstRow = dstFace + y * dstDim * 3;
      for (let x = 0; x < dstDim; x++) {
        const fx = (x + 0.5) * scale - 0.5;
        const ix = Math.floor(fx);
        const x0 = ix < 0 ? 0 : ix > maxIdx ? maxIdx : ix;
        const x1 = x0 < maxIdx ? x0 + 1 : maxIdx;
        const tx = fx < 0 ? 0 : fx > maxIdx ? 0 : fx - ix;
        const itx = 1 - tx;
        const w00 = itx * ity;
        const w10 = tx * ity;
        const w01 = itx * ty;
        const w11 = tx * ty;
        const i00 = row0 + x0 * 3;
        const i10 = row0 + x1 * 3;
        const i01 = row1 + x0 * 3;
        const i11 = row1 + x1 * 3;
        const di = dstRow + x * 3;
        out[di] =
          (src[i00] as number) * w00 +
          (src[i10] as number) * w10 +
          (src[i01] as number) * w01 +
          (src[i11] as number) * w11;
        out[di + 1] =
          (src[i00 + 1] as number) * w00 +
          (src[i10 + 1] as number) * w10 +
          (src[i01 + 1] as number) * w01 +
          (src[i11 + 1] as number) * w11;
        out[di + 2] =
          (src[i00 + 2] as number) * w00 +
          (src[i10 + 2] as number) * w10 +
          (src[i01 + 2] as number) * w01 +
          (src[i11 + 2] as number) * w11;
      }
    }
  }
  return out;
}

function packBaseCubeRgb32fToRgba16fBytes(baseRgb: Float32Array, faceSize: number): Uint8Array {
  const texels = 6 * faceSize * faceSize;
  const outU16 = new Uint16Array(texels * 4);
  for (let i = 0; i < texels; i++) {
    const si = i * 3;
    const di = i * 4;
    outU16[di] = float32ToHalf(baseRgb[si] ?? 0);
    outU16[di + 1] = float32ToHalf(baseRgb[si + 1] ?? 0);
    outU16[di + 2] = float32ToHalf(baseRgb[si + 2] ?? 0);
    outU16[di + 3] = 0x3c00;
  }
  return new Uint8Array(outU16.buffer, outU16.byteOffset, outU16.byteLength);
}

export function bakeEquirectCubemapPayload(
  img: { width?: number; height?: number; data?: ArrayBufferView } | null | undefined,
  flipY: boolean,
  isSrgb: boolean,
  deferPrefilterToNative = false,
):
  | {
      readonly faceSize: number;
      readonly mipCount: number;
      readonly format: TextureFormatCode;
      readonly data: Uint8Array;
      readonly prefiltered: boolean;
      readonly prefilterEnvCubemap?: boolean;
    }
  | undefined {
  if (img == null || img.data === undefined) return undefined;
  const srcW = Math.max(1, Math.floor(img.width ?? 0));
  const srcH = Math.max(1, Math.floor(img.height ?? 0));
  if (img.data instanceof Float32Array || img.data instanceof Uint16Array) {
    // Sample at CubeMapNode(image.height) resolution (e.g. 64 for 128x64 equirects) so sharp
    // horizon/softbox transitions keep the exact 64x64 bilinear footprint, then bilinearly
    // upsample to 128x128 before PMREM prefiltering so every cubemap retains 5 GGX specular
    // mips (specMaxMip = 4) AND a full 4x4 diffuse irradiance mip (never 2x2).
    const sampleSize = Math.max(32, Math.min(128, 1 << Math.floor(Math.log2(srcH))));
    const rawBaseRgb = bakeEquirectToCubemapRgb32f(
      img.data,
      srcW,
      srcH,
      img.data instanceof Uint16Array,
      sampleSize,
      flipY,
    );
    const baseRgb =
      sampleSize < 128 ? upsampleCubemapBilinearRgb32f(rawBaseRgb, sampleSize, 128) : rawBaseRgb;
    if (deferPrefilterToNative) {
      const layout = computeEnvPmremMipCount(128);
      return {
        faceSize: layout.faceSize,
        mipCount: layout.mipCount,
        format: TEXTURE_FORMAT_RGBA16_FLOAT as TextureFormatCode,
        data: packBaseCubeRgb32fToRgba16fBytes(baseRgb, 128),
        prefiltered: true,
        prefilterEnvCubemap: true,
      };
    }
    const pmrem = prefilterEnvironmentCubemapRgb32f(baseRgb, 128);
    return {
      faceSize: pmrem.faceSize,
      mipCount: pmrem.mipCount,
      format: TEXTURE_FORMAT_RGBA16_FLOAT as TextureFormatCode,
      data: pmrem.data,
      prefiltered: true,
    };
  }
  if (img.data instanceof Uint8Array || img.data instanceof Uint8ClampedArray) {
    const baseRgb = bakeEquirectU8ToCubemapRgb32f(
      img.data as unknown as ArrayLike<number>,
      srcW,
      srcH,
      64,
      flipY,
      isSrgb,
    );
    if (deferPrefilterToNative) {
      const layout = computeEnvPmremMipCount(64);
      return {
        faceSize: layout.faceSize,
        mipCount: layout.mipCount,
        format: TEXTURE_FORMAT_RGBA16_FLOAT as TextureFormatCode,
        data: packBaseCubeRgb32fToRgba16fBytes(baseRgb, 64),
        prefiltered: true,
        prefilterEnvCubemap: true,
      };
    }
    const pmrem = prefilterEnvironmentCubemapRgb32f(baseRgb, 64);
    return {
      faceSize: pmrem.faceSize,
      mipCount: pmrem.mipCount,
      format: TEXTURE_FORMAT_RGBA16_FLOAT as TextureFormatCode,
      data: pmrem.data,
      prefiltered: true,
    };
  }
  return undefined;
}

export function buildDirectTextureUploadInput(
  texture: Texture,
  key: string,
):
  | Parameters<
      import('@forgeax/engine-render-kernel').KernelStandardSceneRenderer['ensureTexture']
    >[0]
  | undefined {
  const compressed = extractCompressedTexture(texture);
  if (compressed !== undefined) {
    return {
      key,
      width: compressed.width,
      height: compressed.height,
      data: compressed.bytes,
      format: compressed.format,
      mipLevelCount: compressed.mipLevelCount,
      ...(compressed.arrayLayerCount === undefined
        ? {}
        : { arrayLayerCount: compressed.arrayLayerCount }),
      generateMips: false,
      label: texture.name || `three.ctex.${texture.id}`,
    };
  }
  const extracted = extractTexturePayload(texture);
  if (extracted === undefined) return undefined;
  return {
    key,
    width: extracted.width,
    height: extracted.height,
    data: extracted.data,
    format: extracted.format,
    arrayLayerCount: extracted.arrayLayerCount,
    ...(extracted.mipLevelCount === undefined ? {} : { mipLevelCount: extracted.mipLevelCount }),
    generateMips: extracted.generateMips,
    label: texture.name || `three.tex.${texture.id}`,
  };
}

interface ReleasableTexture {
  readonly isRenderTargetTexture?: boolean;
  readonly isDepthTexture?: boolean;
  readonly isVideoTexture?: boolean;
  readonly isCompressedTexture?: boolean;
  readonly isCompressedArrayTexture?: boolean;
  readonly isDataTexture?: boolean;
  readonly isDataArrayTexture?: boolean;
  mipmaps?: Array<{ width?: number; height?: number; data?: ArrayBufferView | null }>;
  image?: {
    width?: number;
    height?: number;
    data?: ArrayBufferView;
    isConnected?: boolean;
    getContext?: unknown;
    close?: () => void;
  };
  source?: { data?: unknown };
}

function releaseConsumedCompressedMips(mipmaps: ReleasableTexture['mipmaps']): boolean {
  if (!Array.isArray(mipmaps)) return false;
  let freed = false;
  for (let i = 0; i < mipmaps.length; i++) {
    const mip = mipmaps[i];
    if (mip?.data && mip.data.byteLength > 0) {
      mipmaps[i] = { ...mip, data: null };
      freed = true;
    }
  }
  return freed;
}

function releaseConsumedTextureImage(texAny: ReleasableTexture): boolean {
  const img = texAny.image;
  if (!img) return false;
  if (typeof img.close === 'function') {
    const w = img.width ?? 0;
    const h = img.height ?? 0;
    try {
      img.close();
    } catch {
      // ignore
    }
    if (texAny.source) texAny.source.data = { width: w, height: h };
    return true;
  }
  if (
    typeof img.getContext === 'function' &&
    img.isConnected !== true &&
    (img.width ?? 0) >= 256 &&
    (img.height ?? 0) >= 256
  ) {
    img.width = 0;
    img.height = 0;
    return true;
  }
  if (
    (img.data instanceof Uint8Array || img.data instanceof Uint8ClampedArray) &&
    img.data.byteLength >= 32768
  ) {
    img.data = new Uint8Array(0);
    return true;
  }
  return false;
}

export function releaseOneShotUploadedTextureCpu(texture: Texture): void {
  const ud = texture.userData as Record<string, unknown> | undefined;
  if (!ud || ud.keepCpu === true || ud._cpuReleased === true) return;
  const texAny = texture as unknown as ReleasableTexture;
  if (
    texAny.isRenderTargetTexture ||
    texAny.isDepthTexture ||
    texAny.isVideoTexture ||
    texAny.isCompressedArrayTexture
  ) {
    return;
  }
  if (texAny.isCompressedTexture) {
    if (ud._releaseUploadedCompressed === true && releaseConsumedCompressedMips(texAny.mipmaps)) {
      ud._cpuReleased = true;
    }
    return;
  }
  if (ud._oneShotStatic !== true || texAny.isDataTexture || texAny.isDataArrayTexture) return;
  if (releaseConsumedTextureImage(texAny)) ud._cpuReleased = true;
}
