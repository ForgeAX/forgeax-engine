// Texture payload extraction, compressed mip packing, sampler mapping, and equirect IBL cubemap baking.

import {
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
} from 'three/src/Three.Core.js';

export interface DirectTextureEntry {
  readonly source: Texture;
  readonly key: string;
  textureId: TextureId;
  version: number;
  external: boolean;
  isDepthTexture: boolean;
  mipLevelCount?: number | undefined;
  lastCheckedEpoch: number;
}

export interface DirectEnvCubemapEntry {
  readonly key: string;
  readonly textureId: TextureId;
  readonly mipCount: number;
  readonly prefiltered: boolean;
  readonly version: number;
  readonly owned: boolean;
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
      const raw = new Uint8Array(
        imgData.data.buffer,
        imgData.data.byteOffset,
        imgData.data.byteLength,
      );
      return {
        width,
        height,
        rgbaBytes: expandDataTextureToRgba8(raw, width, height, RGBAFormat, flipY),
      };
    }
  }
  if (typeof document !== 'undefined' && isCanvasImageSource(image)) {
    const canvas = document.createElement('canvas');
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

function extractTypedDataTexture(
  texture: Texture,
  w: number,
  h: number,
  raw: ArrayBufferView,
): ExtractedTexturePayload | undefined {
  const channels = channelsForThreeFormat(Number(texture.format));
  const srgb = texture.colorSpace === SRGBColorSpace;
  const wantMips = texture.generateMipmaps !== false && w > 1 && h > 1;
  const format =
    raw instanceof Uint8Array || raw instanceof Uint8ClampedArray
      ? resolveUnormFormatCode(channels, srgb)
      : raw instanceof Uint16Array || raw instanceof Float32Array
        ? resolveFloatFormatCode(channels, true)
        : undefined;
  if (format === undefined) return undefined;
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
    generateMips:
      raw instanceof Float32Array ? wantMips && texture.type !== HalfFloatType : wantMips,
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
    | { width?: number; height?: number; data?: ArrayBufferView }
    | null
    | undefined;
  if (image == null) return undefined;
  if (image.data !== undefined) {
    const w = Math.floor(image.width ?? 0);
    const h = Math.floor(image.height ?? 0);
    if (w < 1 || h < 1) return undefined;
    return extractTypedDataTexture(texture, w, h, image.data);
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
  const maxX = srcW - 1;
  const maxY = srcH - 1;
  const dir = new Float64Array(3);
  for (let face = 0; face < 6; face++) {
    const faceBase = face * faceSize * faceSize * 3;
    for (let y = 0; y < faceSize; y++) {
      const v = (y + 0.5) * invSize - 1;
      const rowBase = faceBase + y * faceSize * 3;
      for (let x = 0; x < faceSize; x++) {
        const u = (x + 0.5) * invSize - 1;
        writeEquirectFaceDir(face, u, v, dir);
        const dx = dir[0] as number;
        const dy = dir[1] as number;
        const dz = dir[2] as number;
        const invLen = 1 / Math.sqrt(dx * dx + dy * dy + dz * dz);
        const eu = Math.atan2(dz * invLen, dx * invLen) * inv2Pi + 0.5;
        const ny = dy * invLen;
        const evRaw = Math.acos(ny < -1 ? -1 : ny > 1 ? 1 : ny) * invPi;
        const ev = flipY ? evRaw : 1 - evRaw;
        let sx = (eu * srcW) | 0;
        let sy = (ev * srcH) | 0;
        if (sx < 0) sx = 0;
        else if (sx > maxX) sx = maxX;
        if (sy < 0) sy = 0;
        else if (sy > maxY) sy = maxY;
        const sIdx = (sy * srcW + sx) * channels;
        const dIdx = rowBase + x * 3;
        if (isHalfFloat) {
          const r = halfToFloat32(srcData[sIdx] as number);
          out[dIdx] = r;
          out[dIdx + 1] = channels >= 2 ? halfToFloat32(srcData[sIdx + 1] as number) : r;
          out[dIdx + 2] = channels >= 3 ? halfToFloat32(srcData[sIdx + 2] as number) : r;
        } else {
          const r = srcData[sIdx] as number;
          out[dIdx] = r;
          out[dIdx + 1] = channels >= 2 ? (srcData[sIdx + 1] as number) : r;
          out[dIdx + 2] = channels >= 3 ? (srcData[sIdx + 2] as number) : r;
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
  const inv255 = 1 / 255;
  const maxX = srcW - 1;
  const maxY = srcH - 1;
  const srgbLut = isSrgb ? getSrgbU8ToLinearLut() : undefined;
  const dir = new Float64Array(3);
  for (let face = 0; face < 6; face++) {
    const faceBase = face * faceSize * faceSize * 3;
    for (let y = 0; y < faceSize; y++) {
      const v = (y + 0.5) * invSize - 1;
      const rowBase = faceBase + y * faceSize * 3;
      for (let x = 0; x < faceSize; x++) {
        const u = (x + 0.5) * invSize - 1;
        writeEquirectFaceDir(face, u, v, dir);
        const dx = dir[0] as number;
        const dy = dir[1] as number;
        const dz = dir[2] as number;
        const invLen = 1 / Math.sqrt(dx * dx + dy * dy + dz * dz);
        const eu = Math.atan2(dz * invLen, dx * invLen) * inv2Pi + 0.5;
        const ny = dy * invLen;
        const evRaw = Math.acos(ny < -1 ? -1 : ny > 1 ? 1 : ny) * invPi;
        const ev = flipY ? evRaw : 1 - evRaw;
        let sx = (eu * srcW) | 0;
        let sy = (ev * srcH) | 0;
        if (sx < 0) sx = 0;
        else if (sx > maxX) sx = maxX;
        if (sy < 0) sy = 0;
        else if (sy > maxY) sy = maxY;
        const sIdx = (sy * srcW + sx) * channels;
        const dIdx = rowBase + x * 3;
        const r8 = (srcData[sIdx] ?? 0) & 0xff;
        const g8 = channels >= 2 ? (srcData[sIdx + 1] ?? 0) & 0xff : r8;
        const b8 = channels >= 3 ? (srcData[sIdx + 2] ?? 0) & 0xff : r8;
        if (srgbLut !== undefined) {
          out[dIdx] = srgbLut[r8] as number;
          out[dIdx + 1] = srgbLut[g8] as number;
          out[dIdx + 2] = srgbLut[b8] as number;
        } else {
          out[dIdx] = r8 * inv255;
          out[dIdx + 1] = g8 * inv255;
          out[dIdx + 2] = b8 * inv255;
        }
      }
    }
  }
  return out;
}

export function bakeEquirectCubemapPayload(
  img: { width?: number; height?: number; data?: ArrayBufferView } | null | undefined,
  flipY: boolean,
  isSrgb: boolean,
):
  | {
      readonly faceSize: number;
      readonly mipCount: number;
      readonly format: TextureFormatCode;
      readonly data: Uint8Array;
      readonly prefiltered: boolean;
    }
  | undefined {
  if (img == null || img.data === undefined) return undefined;
  const srcW = Math.max(1, Math.floor(img.width ?? 0));
  const srcH = Math.max(1, Math.floor(img.height ?? 0));
  if (img.data instanceof Float32Array || img.data instanceof Uint16Array) {
    const baseRgb = bakeEquirectToCubemapRgb32f(
      img.data,
      srcW,
      srcH,
      img.data instanceof Uint16Array,
      128,
      flipY,
    );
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
