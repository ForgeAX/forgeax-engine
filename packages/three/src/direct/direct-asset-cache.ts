// Direct-to-RenderKernel asset translator & versioned cache for Three.js geometries, textures, and materials.
// Translates Three CPU objects directly into RenderKernel GPU assets without ECS World or packages/render.

import {
  type KernelPrimitiveTopology,
  type KernelSamplerDesc,
  type KernelStandardMaterialInput,
  type KernelStandardSceneRenderer,
  type KernelStandardSubmeshInput,
  type MaterialId,
  type MeshId,
  type SamplerId,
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
  AdditiveBlending,
  type BufferAttribute,
  type BufferGeometry,
  ClampToEdgeWrapping,
  Color,
  CubeTexture,
  DepthTexture,
  DoubleSide,
  HalfFloatType,
  type InterleavedBufferAttribute,
  LinearMipmapNearestFilter,
  type Material,
  type Mesh,
  MirroredRepeatWrapping,
  NearestFilter,
  NearestMipmapLinearFilter,
  NearestMipmapNearestFilter,
  RED_GREEN_RGTC2_Format,
  RED_RGTC1_Format,
  RedFormat,
  RepeatWrapping,
  RGB_BPTC_UNSIGNED_Format,
  RGBA_ASTC_4x4_Format,
  RGBA_BPTC_Format,
  RGBA_ETC2_EAC_Format,
  RGBAFormat,
  RGFormat,
  SRGBColorSpace,
  type Texture,
} from 'three/src/Three.Core.js';

import { filteredEnvironmentSource } from '../render-targets';

type ThreeAttribute = BufferAttribute | InterleavedBufferAttribute;

export interface DirectMeshEntry {
  readonly key: string;
  meshId: MeshId;
  skinned: boolean;
  vertexCount: number;
  indexCount: number;
  isUint32Index: boolean;
  submeshes: readonly {
    readonly firstIndex: number;
    readonly indexCount: number;
    readonly baseVertex: number;
    readonly firstVertex: number;
    readonly vertexCount: number;
  }[];
  boundsMin: readonly [number, number, number];
  boundsMax: readonly [number, number, number];
  posVersion: number;
  normVersion: number;
  uvVersion: number;
  idxVersion: number;
  structuralVersion: number;
  lastCheckedEpoch: number;
  stagingVertices?: Float32Array;
}

export interface DirectMaterialEntry {
  readonly key: string;
  materialId: MaterialId;
  transparent: boolean;
  additive: boolean;
  masked: boolean;
  unlit: boolean;
  doubleSided: boolean;
  depthWrite: boolean;
  skinned: boolean;
  queue: number;
  baseColor: [number, number, number, number];
  emissive: [number, number, number];
  roughness: number;
  metallic: number;
  alphaCutoff: number;
  normalScale: number;
  occlusionStrength: number;
  baseColorTexId: TextureId | undefined;
  normalTexId: TextureId | undefined;
  mrTexId: TextureId | undefined;
  emissiveTexId: TextureId | undefined;
  aoTexId: TextureId | undefined;
  lastExternalTexVer: number;
  lastMap: Texture | null | undefined;
  lastMapVer: number;
  lastNormalMap: Texture | null | undefined;
  lastNormalMapVer: number;
  lastMrMap: Texture | null | undefined;
  lastMrMapVer: number;
  lastEmissiveMap: Texture | null | undefined;
  lastEmissiveMapVer: number;
  lastAoMap: Texture | null | undefined;
  lastAoMapVer: number;
  structuralVersion: number;
  lastCheckedEpoch: number;
}

export interface DirectTextureEntry {
  readonly key: string;
  textureId: TextureId;
  version: number;
  external: boolean;
  isDepthTexture: boolean;
  lastCheckedEpoch: number;
}

const tempColor = new Color();

function attrVersion(attr: ThreeAttribute | undefined): number {
  if (attr === undefined) return -1;
  const interleaved = attr as InterleavedBufferAttribute;
  return interleaved.isInterleavedBufferAttribute === true
    ? interleaved.data.version
    : (attr as BufferAttribute).version;
}

function readVecComponent(attr: ThreeAttribute | undefined, idx: number, comp: number): number {
  if (attr === undefined) return 0;
  if (comp === 0) return attr.getX(idx);
  if (comp === 1) return attr.getY(idx);
  if (comp === 2) return attr.getZ(idx);
  return attr.getW(idx);
}

function writeOrthoTangent(
  out: Float32Array,
  base: number,
  nx: number,
  ny: number,
  nz: number,
): void {
  const upX = Math.abs(ny) < 0.99 ? 0 : 1;
  const upY = Math.abs(ny) < 0.99 ? 1 : 0;
  const upZ = 0;
  let tx = upY * nz - upZ * ny;
  let ty = upZ * nx - upX * nz;
  let tz = upX * ny - upY * nx;
  const len = Math.hypot(tx, ty, tz);
  if (len > 1e-6) {
    tx /= len;
    ty /= len;
    tz /= len;
  } else {
    tx = 1;
    ty = 0;
    tz = 0;
  }
  out[base] = tx;
  out[base + 1] = ty;
  out[base + 2] = tz;
  out[base + 3] = 1;
}

function writeVertexTail(
  out: Float32Array,
  base: number,
  i: number,
  nx: number,
  ny: number,
  nz: number,
  uv: ThreeAttribute | undefined,
  tan: ThreeAttribute | undefined,
  skinIdx: ThreeAttribute | undefined,
  skinWgt: ThreeAttribute | undefined,
  skinned: boolean,
): void {
  out[base + 6] = uv !== undefined ? uv.getX(i) : 0;
  out[base + 7] = uv !== undefined ? uv.getY(i) : 0;
  if (tan !== undefined) {
    out[base + 8] = tan.getX(i);
    out[base + 9] = tan.getY(i);
    out[base + 10] = tan.getZ(i);
    out[base + 11] = tan.itemSize >= 4 ? tan.getW(i) : 1;
  } else {
    writeOrthoTangent(out, base + 8, nx, ny, nz);
  }
  if (skinned) {
    out[base + 12] = readVecComponent(skinIdx, i, 0);
    out[base + 13] = readVecComponent(skinIdx, i, 1);
    out[base + 14] = readVecComponent(skinIdx, i, 2);
    out[base + 15] = readVecComponent(skinIdx, i, 3);
    out[base + 16] = readVecComponent(skinWgt, i, 0);
    out[base + 17] = readVecComponent(skinWgt, i, 1);
    out[base + 18] = readVecComponent(skinWgt, i, 2);
    out[base + 19] = readVecComponent(skinWgt, i, 3);
  }
}

function expandBounds(
  bMin: [number, number, number],
  bMax: [number, number, number],
  px: number,
  py: number,
  pz: number,
): void {
  if (px < bMin[0]) bMin[0] = px;
  if (py < bMin[1]) bMin[1] = py;
  if (pz < bMin[2]) bMin[2] = pz;
  if (px > bMax[0]) bMax[0] = px;
  if (py > bMax[1]) bMax[1] = py;
  if (pz > bMax[2]) bMax[2] = pz;
}

function packGeometryVertices(
  geometry: BufferGeometry,
  skinned: boolean,
  primitiveTopology: KernelPrimitiveTopology = 'triangle-list',
  reuseBuffer?: Float32Array,
): {
  readonly vertices: Float32Array;
  readonly vertexCount: number;
  readonly boundsMin: [number, number, number];
  readonly boundsMax: [number, number, number];
} {
  const pos = geometry.getAttribute('position') as ThreeAttribute | undefined;
  const stride = skinned ? 20 : 12;
  if (pos === undefined || pos.count === 0) {
    return {
      vertices: new Float32Array(stride),
      vertexCount: 1,
      boundsMin: [0, 0, 0],
      boundsMax: [0, 0, 0],
    };
  }
  const norm = geometry.getAttribute('normal') as ThreeAttribute | undefined;
  const col =
    primitiveTopology !== 'triangle-list'
      ? (geometry.getAttribute('color') as ThreeAttribute | undefined)
      : undefined;
  const uv = geometry.getAttribute('uv') as ThreeAttribute | undefined;
  const tan = geometry.getAttribute('tangent') as ThreeAttribute | undefined;
  const skinIdx = skinned
    ? (geometry.getAttribute('skinIndex') as ThreeAttribute | undefined)
    : undefined;
  const skinWgt = skinned
    ? (geometry.getAttribute('skinWeight') as ThreeAttribute | undefined)
    : undefined;

  const count = pos.count;
  const needed = count * stride;
  const out =
    reuseBuffer !== undefined && reuseBuffer.length === needed
      ? reuseBuffer
      : new Float32Array(needed);
  const bMin: [number, number, number] = [
    Number.POSITIVE_INFINITY,
    Number.POSITIVE_INFINITY,
    Number.POSITIVE_INFINITY,
  ];
  const bMax: [number, number, number] = [
    Number.NEGATIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
  ];

  for (let i = 0; i < count; i++) {
    const base = i * stride;
    const px = pos.getX(i);
    const py = pos.getY(i);
    const pz = pos.getZ(i);
    out[base] = px;
    out[base + 1] = py;
    out[base + 2] = pz;
    expandBounds(bMin, bMax, px, py, pz);

    const nx = col !== undefined ? col.getX(i) : norm !== undefined ? norm.getX(i) : 0;
    const ny = col !== undefined ? col.getY(i) : norm !== undefined ? norm.getY(i) : 1;
    const nz = col !== undefined ? col.getZ(i) : norm !== undefined ? norm.getZ(i) : 0;
    out[base + 3] = nx;
    out[base + 4] = ny;
    out[base + 5] = nz;
    writeVertexTail(out, base, i, nx, ny, nz, uv, tan, skinIdx, skinWgt, skinned);
    if (col !== undefined) {
      out[base + 11] = -1;
    }
  }
  return { vertices: out, vertexCount: count, boundsMin: bMin, boundsMax: bMax };
}

function extractGeometryIndices(
  geometry: BufferGeometry,
  vertexCount: number,
  closeLineLoop = false,
): Uint16Array | Uint32Array | undefined {
  const idx = geometry.getIndex();
  if (closeLineLoop) {
    if (idx !== null && idx.count >= 2) {
      const n = idx.count;
      const out = new Uint32Array(n * 2);
      for (let i = 0; i < n; i++) {
        out[i * 2] = idx.getX(i);
        out[i * 2 + 1] = idx.getX((i + 1) % n);
      }
      return out;
    }
    if (vertexCount >= 2) {
      const out = new Uint32Array(vertexCount * 2);
      for (let i = 0; i < vertexCount; i++) {
        out[i * 2] = i;
        out[i * 2 + 1] = (i + 1) % vertexCount;
      }
      return out;
    }
    return undefined;
  }
  if (idx === null) return undefined;
  const arr = idx.array;
  if (arr instanceof Uint16Array || arr instanceof Uint32Array) {
    return arr;
  }
  const out = new Uint32Array(idx.count);
  for (let i = 0; i < idx.count; i++) out[i] = idx.getX(i);
  return out;
}

function buildGeometrySubmeshes(
  geometry: BufferGeometry,
  vertexCount: number,
  indexCount: number,
  useGroups: boolean,
): KernelStandardSubmeshInput[] {
  const isIndexed = indexCount > 0;
  const maxElems = isIndexed ? indexCount : vertexCount;
  const drawStart = Math.max(0, geometry.drawRange.start);
  const drawEnd = Math.min(maxElems, drawStart + Math.max(0, geometry.drawRange.count));

  if (!useGroups || geometry.groups.length === 0) {
    const count = Math.max(0, drawEnd - drawStart);
    return isIndexed
      ? [{ firstIndex: drawStart, indexCount: count, baseVertex: 0, firstVertex: 0, vertexCount }]
      : [
          {
            firstIndex: 0,
            indexCount: 0,
            baseVertex: 0,
            firstVertex: drawStart,
            vertexCount: count,
          },
        ];
  }
  return geometry.groups.map((g) => {
    const start = Math.max(drawStart, g.start);
    const end = Math.min(drawEnd, g.start + g.count);
    const count = Math.max(0, end - start);
    return isIndexed
      ? { firstIndex: start, indexCount: count, baseVertex: 0, firstVertex: 0, vertexCount }
      : { firstIndex: 0, indexCount: 0, baseVertex: 0, firstVertex: start, vertexCount: count };
  });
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
  if (channels === 4 && !flipY && src.byteLength >= expected) {
    return src instanceof Uint8Array && src.byteLength === expected
      ? src
      : new Uint8Array(src.buffer, src.byteOffset, expected);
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
    getContext?: (kind: string, opts?: unknown) => CanvasRenderingContext2D | null;
  };
  const width = Math.floor(rec.naturalWidth ?? rec.width ?? 0);
  const height = Math.floor(rec.naturalHeight ?? rec.height ?? 0);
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

interface ExtractedTexturePayload {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
  readonly format: TextureFormatCode;
  readonly arrayLayerCount: number;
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

interface ExtractedCompressedTexture {
  readonly width: number;
  readonly height: number;
  readonly format: GPUTextureFormat;
  readonly mipLevelCount: number;
  readonly bytes: Uint8Array;
}

function mapThreeCompressedFormatToGpu(
  threeFormat: number,
  srgb: boolean,
): GPUTextureFormat | undefined {
  switch (threeFormat) {
    case RGBA_BPTC_Format:
      return srgb ? 'bc7-rgba-unorm-srgb' : 'bc7-rgba-unorm';
    case RGBA_ASTC_4x4_Format:
      return srgb ? 'astc-4x4-unorm-srgb' : 'astc-4x4-unorm';
    case RGBA_ETC2_EAC_Format:
      return srgb ? 'etc2-rgba8unorm-srgb' : 'etc2-rgba8unorm';
    case RED_GREEN_RGTC2_Format:
      return 'bc5-rg-unorm';
    case RED_RGTC1_Format:
      return 'bc4-r-unorm';
    case RGB_BPTC_UNSIGNED_Format:
      return 'bc6h-rgb-ufloat';
    default:
      return undefined;
  }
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

function extractCompressedTexture(texture: Texture): ExtractedCompressedTexture | undefined {
  const isCompressed = (texture as { isCompressedTexture?: boolean }).isCompressedTexture === true;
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
  const img = texture.image as { width?: number; height?: number } | null | undefined;
  const width = Math.floor(baseMip?.width ?? img?.width ?? 0);
  const height = Math.floor(baseMip?.height ?? img?.height ?? 0);
  if (width < 1 || height < 1) return undefined;

  const { slices, totalBytes } = collectCompressedMipSlices(mips);
  if (slices.length === 0 || totalBytes === 0) return undefined;
  const packed = packCompressedMipSlices(slices, totalBytes);
  if (packed === undefined) return undefined;
  return {
    width,
    height,
    format: gpuFormat,
    mipLevelCount: slices.length,
    bytes: packed,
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

  if (raw instanceof Uint8Array || raw instanceof Uint8ClampedArray) {
    const needed = w * h * channels;
    const u8 = new Uint8Array(raw.buffer, raw.byteOffset, Math.min(raw.byteLength, needed));
    const data = texture.flipY ? flipRowsBytes(u8, w, h, channels) : u8;
    return {
      width: w,
      height: h,
      data,
      format: resolveUnormFormatCode(channels, srgb),
      arrayLayerCount: 1,
      generateMips: wantMips,
    };
  }
  if (raw instanceof Uint16Array) {
    const bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
    const bpp = channels * 2;
    const data = texture.flipY ? flipRowsBytes(bytes, w, h, bpp) : bytes;
    return {
      width: w,
      height: h,
      data,
      format: resolveFloatFormatCode(channels, true),
      arrayLayerCount: 1,
      generateMips: wantMips,
    };
  }
  if (raw instanceof Float32Array) {
    // Convert Float32Array DataTextures to IEEE-754 half-float (R16F/RG16F/RGBA16F), which preserves
    // full HDR dynamic range (> 1.0) while remaining filterable 'float' across all WebGPU devices
    // without requiring the optional 'float32-filterable' feature.
    const f16 = new Uint16Array(w * h * channels);
    const count = Math.min(f16.length, raw.length);
    for (let i = 0; i < count; i++) {
      f16[i] = float32ToFloat16(raw[i] as number);
    }
    const bytes = new Uint8Array(f16.buffer, f16.byteOffset, f16.byteLength);
    const data = texture.flipY ? flipRowsBytes(bytes, w, h, channels * 2) : bytes;
    return {
      width: w,
      height: h,
      data,
      format: resolveFloatFormatCode(channels, true),
      arrayLayerCount: 1,
      generateMips: wantMips && texture.type !== HalfFloatType,
    };
  }
  return undefined;
}

function extractCubeTexturePayload(texture: Texture): ExtractedTexturePayload | undefined {
  const images = texture.image as unknown;
  if (!Array.isArray(images) || images.length !== 6) return undefined;
  const faces: Uint8Array[] = [];
  let width = 0;
  let height = 0;
  for (let f = 0; f < 6; f++) {
    const face = readCanvasOrImageToRgba8(images[f], false);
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
    generateMips: false,
  };
}

function extractTexturePayload(texture: Texture): ExtractedTexturePayload | undefined {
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

function buildSamplerSpecForTexture(texture: Texture): {
  readonly key: string;
  readonly desc: KernelSamplerDesc;
} {
  const addressModeU = mapThreeAddressMode(Number(texture.wrapS));
  const addressModeV = mapThreeAddressMode(Number(texture.wrapT));
  const magFilter = mapThreeFilterMode(Number(texture.magFilter));
  const minFilter = mapThreeFilterMode(Number(texture.minFilter));
  const mipmapFilter = mapThreeMipmapFilterMode(Number(texture.minFilter));
  const key = `three-smp:${addressModeU}:${addressModeV}:${magFilter}:${minFilter}:${mipmapFilter}`;
  return {
    key,
    desc: {
      addressModeU,
      addressModeV,
      addressModeW: 'clamp-to-edge',
      magFilter,
      minFilter,
      mipmapFilter,
      label: key,
    },
  };
}

interface ExtractedMaterialProps {
  readonly baseColor: [number, number, number, number];
  readonly emissive: [number, number, number];
  readonly roughness: number;
  readonly metallic: number;
  readonly alphaCutoff: number;
  readonly transparent: boolean;
  readonly additive: boolean;
  readonly masked: boolean;
  readonly unlit: boolean;
  readonly doubleSided: boolean;
  readonly depthWrite: boolean;
  readonly normalScale: number;
  readonly occlusionStrength: number;
  readonly map: Texture | null | undefined;
  readonly normalMap: Texture | null | undefined;
  readonly mrMap: Texture | null | undefined;
  readonly emissiveMap: Texture | null | undefined;
  readonly aoMap: Texture | null | undefined;
}

function isMaterialUnlit(m: ThreeMaterialLike): boolean {
  return (
    m.isMeshBasicMaterial === true ||
    m.isMeshBasicNodeMaterial === true ||
    m.isLineBasicMaterial === true ||
    m.isLineDashedMaterial === true ||
    m.isPointsMaterial === true ||
    m.isSpriteMaterial === true
  );
}

function extractMaterialProps(material: Material): ExtractedMaterialProps {
  const m = material as ThreeMaterialLike;
  const col = m.color !== undefined ? tempColor.copy(m.color) : tempColor.setRGB(1, 1, 1);
  const opacity = Number.isFinite(material.opacity)
    ? Math.max(0, Math.min(1, material.opacity))
    : 1;
  const emIntensity = m.emissiveIntensity ?? 1;
  const emR = (m.emissive?.r ?? 0) * emIntensity;
  const emG = (m.emissive?.g ?? 0) * emIntensity;
  const emB = (m.emissive?.b ?? 0) * emIntensity;
  const additive = material.blending === AdditiveBlending;
  const transparent = material.transparent === true || additive;
  const alphaCutoff = material.alphaTest > 0 ? material.alphaTest : 0;
  const masked = !transparent && alphaCutoff > 0;
  const unlit = isMaterialUnlit(m);
  const doubleSided =
    material.side === DoubleSide ||
    m.isSpriteMaterial === true ||
    m.isLineBasicMaterial === true ||
    m.isLineDashedMaterial === true ||
    m.isPointsMaterial === true;
  const depthWrite = material.depthWrite;
  return {
    baseColor: [col.r, col.g, col.b, opacity],
    emissive: [emR, emG, emB],
    roughness: m.roughness ?? 0.5,
    metallic: m.metalness ?? 0.0,
    alphaCutoff,
    transparent,
    additive,
    masked,
    unlit,
    doubleSided,
    depthWrite,
    normalScale: m.normalScale?.x ?? 1.0,
    occlusionStrength: m.aoMapIntensity ?? 1.0,
    map: m.map,
    normalMap: m.normalMap,
    mrMap: m.roughnessMap ?? m.metalnessMap,
    emissiveMap: m.emissiveMap,
    aoMap: m.aoMap,
  };
}

type ThreeMaterialLike = Material & {
  color?: Color;
  emissive?: Color;
  emissiveIntensity?: number;
  roughness?: number;
  metalness?: number;
  normalScale?: { x?: number };
  aoMapIntensity?: number;
  map?: Texture | null;
  normalMap?: Texture | null;
  roughnessMap?: Texture | null;
  metalnessMap?: Texture | null;
  emissiveMap?: Texture | null;
  aoMap?: Texture | null;
  isMeshBasicMaterial?: boolean;
  isMeshBasicNodeMaterial?: boolean;
  isLineBasicMaterial?: boolean;
  isLineDashedMaterial?: boolean;
  isPointsMaterial?: boolean;
  isSpriteMaterial?: boolean;
};

function existingMaterialStructureMatches(
  existing: DirectMaterialEntry,
  m: ThreeMaterialLike,
  skinned: boolean,
  mapTexId: TextureId | undefined,
  normTexId: TextureId | undefined,
  mrTexId: TextureId | undefined,
  emTexId: TextureId | undefined,
  aoTexId: TextureId | undefined,
): boolean {
  const additive = m.blending === AdditiveBlending;
  const transparent = m.transparent === true || additive;
  const masked = !transparent && m.alphaTest > 0;
  const unlit = isMaterialUnlit(m);
  const doubleSided =
    m.side === DoubleSide ||
    m.isSpriteMaterial === true ||
    m.isLineBasicMaterial === true ||
    m.isLineDashedMaterial === true ||
    m.isPointsMaterial === true;
  if (
    existing.transparent !== transparent ||
    existing.additive !== additive ||
    existing.masked !== masked ||
    existing.unlit !== unlit ||
    existing.doubleSided !== doubleSided ||
    existing.depthWrite !== m.depthWrite ||
    existing.skinned !== skinned
  ) {
    return false;
  }
  return (
    existing.baseColorTexId === mapTexId &&
    existing.normalTexId === normTexId &&
    existing.mrTexId === mrTexId &&
    existing.emissiveTexId === emTexId &&
    existing.aoTexId === aoTexId
  );
}

function existingMaterialColorMatches(
  existing: DirectMaterialEntry,
  m: ThreeMaterialLike,
): boolean {
  const c = m.color;
  const bc = existing.baseColor;
  if (c !== undefined) {
    if (bc[0] !== c.r || bc[1] !== c.g || bc[2] !== c.b) return false;
  } else if (bc[0] !== 1 || bc[1] !== 1 || bc[2] !== 1) {
    return false;
  }
  const rawOp = m.opacity;
  if (rawOp !== bc[3]) {
    const op = Number.isFinite(rawOp) ? Math.max(0, Math.min(1, rawOp)) : 1;
    if (bc[3] !== op) return false;
  }

  const em = m.emissive;
  const ec = existing.emissive;
  if (em === undefined) {
    return ec[0] === 0 && ec[1] === 0 && ec[2] === 0;
  }
  const emI = m.emissiveIntensity ?? 1;
  return ec[0] === em.r * emI && ec[1] === em.g * emI && ec[2] === em.b * emI;
}

function materialTextureRefsClean(
  existing: DirectMaterialEntry,
  m: ThreeMaterialLike,
  externalTexVersion: number,
): boolean {
  const mrRef = m.roughnessMap ?? m.metalnessMap;
  return (
    externalTexVersion === existing.lastExternalTexVer &&
    m.map === existing.lastMap &&
    (m.map == null || m.map.version === existing.lastMapVer) &&
    m.normalMap === existing.lastNormalMap &&
    (m.normalMap == null || m.normalMap.version === existing.lastNormalMapVer) &&
    mrRef === existing.lastMrMap &&
    (mrRef == null || mrRef.version === existing.lastMrMapVer) &&
    m.emissiveMap === existing.lastEmissiveMap &&
    (m.emissiveMap == null || m.emissiveMap.version === existing.lastEmissiveMapVer) &&
    m.aoMap === existing.lastAoMap &&
    (m.aoMap == null || m.aoMap.version === existing.lastAoMapVer)
  );
}

function recordMaterialTextureRefs(
  existing: DirectMaterialEntry,
  m: ThreeMaterialLike,
  externalTexVersion: number,
): void {
  const mrRef = m.roughnessMap ?? m.metalnessMap;
  existing.lastExternalTexVer = externalTexVersion;
  existing.lastMap = m.map;
  existing.lastMapVer = m.map != null ? m.map.version : -1;
  existing.lastNormalMap = m.normalMap;
  existing.lastNormalMapVer = m.normalMap != null ? m.normalMap.version : -1;
  existing.lastMrMap = mrRef;
  existing.lastMrMapVer = mrRef != null ? mrRef.version : -1;
  existing.lastEmissiveMap = m.emissiveMap;
  existing.lastEmissiveMapVer = m.emissiveMap != null ? m.emissiveMap.version : -1;
  existing.lastAoMap = m.aoMap;
  existing.lastAoMapVer = m.aoMap != null ? m.aoMap.version : -1;
}

function existingMaterialScalarsMatch(
  existing: DirectMaterialEntry,
  m: ThreeMaterialLike,
): boolean {
  if (!existingMaterialColorMatches(existing, m)) return false;
  return (
    existing.roughness === (m.roughness ?? 0.5) &&
    existing.metallic === (m.metalness ?? 0.0) &&
    existing.alphaCutoff === (m.alphaTest > 0 ? m.alphaTest : 0) &&
    existing.normalScale === (m.normalScale?.x ?? 1.0) &&
    existing.occlusionStrength === (m.aoMapIntensity ?? 1.0)
  );
}

interface DirectMorphMeshState {
  readonly entry: DirectMeshEntry;
  readonly baseVertices: Float32Array;
  readonly stagingVertices: Float32Array;
  readonly lastWeights: Float32Array;
  readonly geometry: BufferGeometry;
  readonly skinned: boolean;
  readonly grouped: boolean;
  posVersion: number;
  normVersion: number;
  idxVersion: number;
}

interface DirectEnvCubemapEntry {
  readonly key: string;
  readonly textureId: TextureId;
  readonly mipCount: number;
  readonly version: number;
  readonly owned: boolean;
}

function morphWeightsMatch(weights: readonly number[], snap: Float32Array): boolean {
  if (weights.length !== snap.length) return false;
  for (let i = 0; i < weights.length; i++) {
    if (snap[i] !== weights[i]) return false;
  }
  return true;
}

function applyMorphTargetsToStaging(
  geometry: BufferGeometry,
  weights: readonly number[],
  baseVertices: Float32Array,
  staging: Float32Array,
  stride: number,
  vertexCount: number,
): void {
  staging.set(baseVertices);
  const morphPos = geometry.morphAttributes.position as readonly ThreeAttribute[] | undefined;
  const morphNorm = geometry.morphAttributes.normal as readonly ThreeAttribute[] | undefined;
  const relative = geometry.morphTargetsRelative === true;
  if (morphPos === undefined || morphPos.length === 0) return;

  for (let m = 0; m < morphPos.length && m < weights.length; m++) {
    const w = weights[m] ?? 0;
    if (w === 0) continue;
    const pAttr = morphPos[m];
    if (pAttr === undefined) continue;
    const nAttr = morphNorm?.[m];
    const count = Math.min(vertexCount, pAttr.count);
    for (let i = 0; i < count; i++) {
      const off = i * stride;
      if (relative) {
        staging[off] = (staging[off] as number) + pAttr.getX(i) * w;
        staging[off + 1] = (staging[off + 1] as number) + pAttr.getY(i) * w;
        staging[off + 2] = (staging[off + 2] as number) + pAttr.getZ(i) * w;
      } else {
        staging[off] =
          (staging[off] as number) + (pAttr.getX(i) - (baseVertices[off] as number)) * w;
        staging[off + 1] =
          (staging[off + 1] as number) + (pAttr.getY(i) - (baseVertices[off + 1] as number)) * w;
        staging[off + 2] =
          (staging[off + 2] as number) + (pAttr.getZ(i) - (baseVertices[off + 2] as number)) * w;
      }
      if (nAttr !== undefined && i < nAttr.count) {
        if (relative) {
          staging[off + 3] = (staging[off + 3] as number) + nAttr.getX(i) * w;
          staging[off + 4] = (staging[off + 4] as number) + nAttr.getY(i) * w;
          staging[off + 5] = (staging[off + 5] as number) + nAttr.getZ(i) * w;
        } else {
          staging[off + 3] =
            (staging[off + 3] as number) + (nAttr.getX(i) - (baseVertices[off + 3] as number)) * w;
          staging[off + 4] =
            (staging[off + 4] as number) + (nAttr.getY(i) - (baseVertices[off + 4] as number)) * w;
          staging[off + 5] =
            (staging[off + 5] as number) + (nAttr.getZ(i) - (baseVertices[off + 5] as number)) * w;
        }
      }
    }
  }
}

function cubemapFaceDirection(
  face: number,
  u: number,
  v: number,
): readonly [number, number, number] {
  if (face === 0) return [1, -v, -u];
  if (face === 1) return [-1, -v, u];
  if (face === 2) return [u, 1, v];
  if (face === 3) return [u, -1, -v];
  if (face === 4) return [u, -v, 1];
  return [-u, -v, -1];
}

function bakeEquirectToCubemapRgba8(
  srcData: ArrayLike<number>,
  srcW: number,
  srcH: number,
  scaleTo255: number,
  faceSize: number,
): Uint8Array {
  const channels = Math.max(1, Math.min(4, Math.floor(srcData.length / Math.max(1, srcW * srcH))));
  const out = new Uint8Array(6 * faceSize * faceSize * 4);
  const invSize = 2 / faceSize;
  const inv2Pi = 1 / (Math.PI * 2);
  const invPi = 1 / Math.PI;
  for (let face = 0; face < 6; face++) {
    const faceBase = face * faceSize * faceSize * 4;
    for (let y = 0; y < faceSize; y++) {
      const v = (y + 0.5) * invSize - 1;
      for (let x = 0; x < faceSize; x++) {
        const u = (x + 0.5) * invSize - 1;
        const [dx, dy, dz] = cubemapFaceDirection(face, u, v);
        const invLen = 1 / Math.hypot(dx, dy, dz);
        const nx = dx * invLen;
        const ny = dy * invLen;
        const nz = dz * invLen;
        const eu = Math.atan2(nz, nx) * inv2Pi + 0.5;
        const ev = Math.acos(Math.max(-1, Math.min(1, ny))) * invPi;
        const sx = Math.max(0, Math.min(srcW - 1, Math.floor(eu * srcW)));
        const sy = Math.max(0, Math.min(srcH - 1, Math.floor(ev * srcH)));
        const sIdx = (sy * srcW + sx) * channels;
        const dIdx = faceBase + (y * faceSize + x) * 4;
        const r = (srcData[sIdx] ?? 0) * scaleTo255;
        const g = (channels >= 2 ? (srcData[sIdx + 1] ?? 0) : (srcData[sIdx] ?? 0)) * scaleTo255;
        const b = (channels >= 3 ? (srcData[sIdx + 2] ?? 0) : (srcData[sIdx] ?? 0)) * scaleTo255;
        out[dIdx] = Math.max(0, Math.min(255, Math.round(r)));
        out[dIdx + 1] = Math.max(0, Math.min(255, Math.round(g)));
        out[dIdx + 2] = Math.max(0, Math.min(255, Math.round(b)));
        out[dIdx + 3] = 255;
      }
    }
  }
  return out;
}

const MAX_DENSE_ASSET_ID = 262_144;

export class ThreeDirectAssetCache {
  private readonly renderer: KernelStandardSceneRenderer;
  private readonly meshes = new WeakMap<BufferGeometry, DirectMeshEntry>();
  private readonly meshById: (DirectMeshEntry | undefined)[] = [];
  private readonly meshSourceById: (BufferGeometry | undefined)[] = [];
  private readonly groupedMeshes = new WeakMap<BufferGeometry, DirectMeshEntry>();
  private readonly skinnedMeshes = new WeakMap<BufferGeometry, DirectMeshEntry>();
  private readonly skinnedGroupedMeshes = new WeakMap<BufferGeometry, DirectMeshEntry>();
  private readonly primitiveMeshes = new Map<string, WeakMap<BufferGeometry, DirectMeshEntry>>();
  private readonly morphMeshes = new WeakMap<Mesh, DirectMorphMeshState>();
  private readonly envCubemaps = new WeakMap<Texture, DirectEnvCubemapEntry>();
  private spriteQuadEntry: DirectMeshEntry | undefined;
  private readonly textures = new WeakMap<Texture, DirectTextureEntry>();
  private readonly texById: (DirectTextureEntry | undefined)[] = [];
  private readonly texSourceById: (Texture | undefined)[] = [];
  private readonly materials = new WeakMap<Material, DirectMaterialEntry>();
  private readonly matById: (DirectMaterialEntry | undefined)[] = [];
  private readonly matSourceById: (Material | undefined)[] = [];
  private readonly skinnedMaterials = new WeakMap<Material, DirectMaterialEntry>();
  private readonly primitiveMaterials = new Map<
    KernelPrimitiveTopology,
    WeakMap<Material, DirectMaterialEntry>
  >();
  private readonly samplerIds = new Map<string, SamplerId>();
  private readonly liveMeshKeys = new Set<string>();
  private readonly liveTextureKeys = new Set<string>();
  private readonly liveSamplerKeys = new Set<string>();
  private readonly liveMaterialKeys = new Set<string>();
  private nextId = 1;
  private frameEpoch = 0;
  private externalTexVersion = 0;

  constructor(renderer: KernelStandardSceneRenderer) {
    this.renderer = renderer;
  }

  /** Current per-frame validation epoch used by scene sinks for zero-call fast-path hits. */
  get currentEpoch(): number {
    return this.frameEpoch;
  }

  /** Advances the per-frame deduplication epoch so shared geometries/materials/textures are validated at most once per frame. */
  beginFrameEpoch(): void {
    this.frameEpoch += 1;
  }

  /** Registers an externally owned GPU TextureId (e.g., an offscreen RenderTarget color or depth texture). */
  bindRenderTargetTexture(texture: Texture, textureId: TextureId, isDepthTexture = false): void {
    const existing = this.textures.get(texture);
    const key = existing?.key ?? `three-rt-tex-${this.nextId++}`;
    this.renderer.registerExternalTexture(key, textureId);
    const entry: DirectTextureEntry = {
      key,
      textureId,
      version: texture.version,
      external: true,
      isDepthTexture: isDepthTexture || texture instanceof DepthTexture,
      lastCheckedEpoch: this.frameEpoch,
    };
    this.textures.set(texture, entry);
    this.externalTexVersion += 1;
    const id = texture.id;
    if (id >= 0 && id < MAX_DENSE_ASSET_ID) {
      this.texById[id] = entry;
      this.texSourceById[id] = texture;
    }
  }

  unbindRenderTargetTexture(texture: Texture): void {
    const existing = this.textures.get(texture);
    if (existing === undefined || !existing.external) return;
    this.renderer.unregisterExternalTexture(existing.key);
    this.textures.delete(texture);
    this.externalTexVersion += 1;
    const id = texture.id;
    if (id >= 0 && id < MAX_DENSE_ASSET_ID && this.texSourceById[id] === texture) {
      this.texById[id] = undefined;
      this.texSourceById[id] = undefined;
    }
  }

  ensureSamplerKeyForTexture(texture: Texture | null | undefined): string | undefined {
    if (texture == null) return undefined;
    const spec = buildSamplerSpecForTexture(texture);
    if (this.samplerIds.has(spec.key)) return spec.key;
    const res = this.renderer.ensureSampler(spec.key, spec.desc);
    if (!res.ok) return undefined;
    this.samplerIds.set(spec.key, res.value);
    this.liveSamplerKeys.add(spec.key);
    return spec.key;
  }

  ensureSamplerIdForTexture(texture: Texture | null | undefined): SamplerId | undefined {
    const key = this.ensureSamplerKeyForTexture(texture);
    return key === undefined ? undefined : this.samplerIds.get(key);
  }

  ensureSpriteQuadMesh(): DirectMeshEntry | undefined {
    if (this.spriteQuadEntry !== undefined) return this.spriteQuadEntry;
    // Centered unit XY billboard quad: position(3), normal(3), uv(2), tangent(4)
    const vertices = new Float32Array([
      -0.5, -0.5, 0, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0.5, -0.5, 0, 0, 0, 1, 1, 0, 1, 0, 0, 1, 0.5, 0.5,
      0, 0, 0, 1, 1, 1, 1, 0, 0, 1, -0.5, 0.5, 0, 0, 0, 1, 0, 1, 1, 0, 0, 1,
    ]);
    const indices = new Uint16Array([0, 1, 2, 0, 2, 3]);
    const key = `three-sprite-quad-${this.nextId++}`;
    const res = this.renderer.ensureMesh({
      key,
      vertices,
      indices,
      boundsMin: [-0.5, -0.5, -0.01],
      boundsMax: [0.5, 0.5, 0.01],
      label: 'three.sprite.unit-quad',
    });
    if (!res.ok) return undefined;
    this.liveMeshKeys.add(key);
    this.spriteQuadEntry = {
      key,
      meshId: res.value,
      skinned: false,
      vertexCount: 4,
      indexCount: 6,
      isUint32Index: false,
      submeshes: [{ firstIndex: 0, indexCount: 6, baseVertex: 0, firstVertex: 0, vertexCount: 4 }],
      boundsMin: [-0.5, -0.5, -0.01],
      boundsMax: [0.5, 0.5, 0.01],
      posVersion: 0,
      normVersion: 0,
      uvVersion: 0,
      idxVersion: 0,
      structuralVersion: 1,
      lastCheckedEpoch: this.frameEpoch,
    };
    return this.spriteQuadEntry;
  }

  private selectPrimitiveMeshMap(
    topology: KernelPrimitiveTopology,
    closeLineLoop: boolean,
  ): WeakMap<BufferGeometry, DirectMeshEntry> {
    const mapKey = closeLineLoop ? `${topology}:loop` : topology;
    let map = this.primitiveMeshes.get(mapKey);
    if (map === undefined) {
      map = new WeakMap<BufferGeometry, DirectMeshEntry>();
      this.primitiveMeshes.set(mapKey, map);
    }
    return map;
  }

  private selectMeshWeakMap(
    skinned: boolean,
    grouped: boolean,
    topology: KernelPrimitiveTopology = 'triangle-list',
    closeLineLoop = false,
  ): WeakMap<BufferGeometry, DirectMeshEntry> {
    if (topology !== 'triangle-list' || closeLineLoop) {
      return this.selectPrimitiveMeshMap(topology, closeLineLoop);
    }
    if (skinned) return grouped ? this.skinnedGroupedMeshes : this.skinnedMeshes;
    return grouped ? this.groupedMeshes : this.meshes;
  }

  private lookupMeshEntry(
    geometry: BufferGeometry,
    skinned: boolean,
    grouped: boolean,
    topology: KernelPrimitiveTopology = 'triangle-list',
    closeLineLoop = false,
  ): DirectMeshEntry | undefined {
    const geoId = geometry.id;
    if (
      topology === 'triangle-list' &&
      !closeLineLoop &&
      !skinned &&
      !grouped &&
      geoId >= 0 &&
      geoId < MAX_DENSE_ASSET_ID
    ) {
      return this.meshSourceById[geoId] === geometry ? this.meshById[geoId] : undefined;
    }
    return this.selectMeshWeakMap(skinned, grouped, topology, closeLineLoop).get(geometry);
  }

  private storeMeshEntry(
    geometry: BufferGeometry,
    skinned: boolean,
    grouped: boolean,
    entry: DirectMeshEntry,
    topology: KernelPrimitiveTopology = 'triangle-list',
    closeLineLoop = false,
  ): void {
    this.selectMeshWeakMap(skinned, grouped, topology, closeLineLoop).set(geometry, entry);
    const geoId = geometry.id;
    if (
      topology === 'triangle-list' &&
      !closeLineLoop &&
      !skinned &&
      !grouped &&
      geoId >= 0 &&
      geoId < MAX_DENSE_ASSET_ID
    ) {
      this.meshById[geoId] = entry;
      this.meshSourceById[geoId] = geometry;
    }
  }

  /** Fast validation path when caller already holds the cached non-skinned, non-grouped `DirectMeshEntry`. */
  validateCachedMeshFast(
    entry: DirectMeshEntry,
    geometry: BufferGeometry,
  ): DirectMeshEntry | undefined {
    if (entry.lastCheckedEpoch === this.frameEpoch) return entry;
    const attrs = geometry.attributes;
    if (
      entry.posVersion === attrVersion(attrs.position as ThreeAttribute | undefined) &&
      entry.normVersion === attrVersion(attrs.normal as ThreeAttribute | undefined) &&
      entry.uvVersion === attrVersion(attrs.uv as ThreeAttribute | undefined) &&
      entry.idxVersion === attrVersion((geometry.index ?? undefined) as ThreeAttribute | undefined)
    ) {
      entry.lastCheckedEpoch = this.frameEpoch;
      return entry;
    }
    return this.ensureMesh(geometry, false, false);
  }

  ensureMesh(
    geometry: BufferGeometry,
    skinned: boolean,
    useGroups = false,
    topology: KernelPrimitiveTopology = 'triangle-list',
    closeLineLoop = false,
  ): DirectMeshEntry | undefined {
    const grouped = topology === 'triangle-list' && useGroups && geometry.groups.length > 0;
    const existing = this.lookupMeshEntry(geometry, skinned, grouped, topology, closeLineLoop);
    if (existing !== undefined && existing.lastCheckedEpoch === this.frameEpoch) {
      return existing;
    }
    const attrs = geometry.attributes;
    const posVer = attrVersion(attrs.position as ThreeAttribute | undefined);
    const normVer = attrVersion(
      (topology !== 'triangle-list' && attrs.color !== undefined ? attrs.color : attrs.normal) as
        | ThreeAttribute
        | undefined,
    );
    const uvVer = attrVersion(attrs.uv as ThreeAttribute | undefined);
    const idxVer = attrVersion((geometry.index ?? undefined) as ThreeAttribute | undefined);
    if (
      existing !== undefined &&
      existing.posVersion === posVer &&
      existing.normVersion === normVer &&
      existing.uvVersion === uvVer &&
      existing.idxVersion === idxVer
    ) {
      existing.lastCheckedEpoch = this.frameEpoch;
      return existing;
    }

    return this.uploadMeshEntry(
      geometry,
      skinned,
      grouped,
      topology,
      closeLineLoop,
      existing,
      posVer,
      normVer,
      uvVer,
      idxVer,
    );
  }

  private uploadMeshEntry(
    geometry: BufferGeometry,
    skinned: boolean,
    grouped: boolean,
    topology: KernelPrimitiveTopology,
    closeLineLoop: boolean,
    existing: DirectMeshEntry | undefined,
    posVer: number,
    normVer: number,
    uvVer: number,
    idxVer: number,
  ): DirectMeshEntry | undefined {
    const packed = packGeometryVertices(geometry, skinned, topology, existing?.stagingVertices);
    const indices = extractGeometryIndices(geometry, packed.vertexCount, closeLineLoop);
    const indexCount = indices?.length ?? 0;

    // Fast in-place GPU vertex buffer update when vertex & index topology is unchanged.
    if (
      existing !== undefined &&
      existing.idxVersion === idxVer &&
      existing.vertexCount === packed.vertexCount &&
      existing.indexCount === indexCount
    ) {
      existing.stagingVertices = packed.vertices;
      const upd = this.renderer.updateMeshVertices(existing.key, packed.vertices);
      if (upd.ok && upd.value) {
        existing.posVersion = posVer;
        existing.normVersion = normVer;
        existing.uvVersion = uvVer;
        existing.boundsMin = packed.boundsMin;
        existing.boundsMax = packed.boundsMax;
        existing.lastCheckedEpoch = this.frameEpoch;
        return existing;
      }
    }

    const submeshes = closeLineLoop
      ? [
          {
            firstIndex: 0,
            indexCount,
            baseVertex: 0,
            firstVertex: 0,
            vertexCount: packed.vertexCount,
          },
        ]
      : buildGeometrySubmeshes(geometry, packed.vertexCount, indexCount, grouped);
    const key = `three-mesh-${this.nextId++}`;
    const res = this.renderer.ensureMesh({
      key,
      vertices: packed.vertices,
      skinned,
      topology,
      indices,
      submeshes,
      boundsMin: packed.boundsMin,
      boundsMax: packed.boundsMax,
      label: geometry.name || `three.geo.${geometry.id}`,
    });
    if (!res.ok) return existing;

    if (existing !== undefined) {
      this.renderer.removeMesh(existing.key);
      this.liveMeshKeys.delete(existing.key);
    }
    this.liveMeshKeys.add(key);
    const rec = this.renderer.getMeshRecord(key);
    const entry: DirectMeshEntry = {
      key,
      meshId: res.value,
      skinned,
      vertexCount: packed.vertexCount,
      indexCount,
      isUint32Index: indices instanceof Uint32Array,
      submeshes: rec?.submeshes ?? [
        {
          firstIndex: 0,
          indexCount,
          baseVertex: 0,
          firstVertex: 0,
          vertexCount: packed.vertexCount,
        },
      ],
      boundsMin: packed.boundsMin,
      boundsMax: packed.boundsMax,
      posVersion: posVer,
      normVersion: normVer,
      uvVersion: uvVer,
      idxVersion: idxVer,
      structuralVersion: (existing?.structuralVersion ?? 0) + 1,
      lastCheckedEpoch: this.frameEpoch,
    };
    this.storeMeshEntry(geometry, skinned, grouped, entry, topology, closeLineLoop);
    return entry;
  }

  private isMorphCacheCompatible(
    existing: DirectMorphMeshState,
    geometry: BufferGeometry,
    skinned: boolean,
    grouped: boolean,
    posVer: number,
    normVer: number,
    idxVer: number,
  ): boolean {
    return (
      existing.geometry === geometry &&
      existing.skinned === skinned &&
      existing.grouped === grouped &&
      existing.posVersion === posVer &&
      existing.normVersion === normVer &&
      existing.idxVersion === idxVer
    );
  }

  private refreshMorphStaging(
    existing: DirectMorphMeshState,
    geometry: BufferGeometry,
    influences: readonly number[],
    skinned: boolean,
  ): DirectMeshEntry {
    if (morphWeightsMatch(influences, existing.lastWeights)) {
      return existing.entry;
    }
    const stride = skinned ? 20 : 12;
    applyMorphTargetsToStaging(
      geometry,
      influences,
      existing.baseVertices,
      existing.stagingVertices,
      stride,
      existing.entry.vertexCount,
    );
    for (let i = 0; i < existing.lastWeights.length; i++) {
      existing.lastWeights[i] = influences[i] ?? 0;
    }
    this.renderer.updateMeshVertices(existing.entry.key, existing.stagingVertices);
    return existing.entry;
  }

  ensureMorphTargetMesh(
    mesh: Mesh,
    geometry: BufferGeometry,
    skinned: boolean,
    useGroups = false,
  ): DirectMeshEntry | undefined {
    const influences = mesh.morphTargetInfluences;
    const morphPos = geometry.morphAttributes.position;
    if (influences === undefined || morphPos === undefined || morphPos.length === 0) {
      return this.ensureMesh(geometry, skinned, useGroups);
    }
    const grouped = useGroups && geometry.groups.length > 0;
    const attrs = geometry.attributes;
    const posVer = attrVersion(attrs.position as ThreeAttribute | undefined);
    const normVer = attrVersion(attrs.normal as ThreeAttribute | undefined);
    const idxVer = attrVersion((geometry.index ?? undefined) as ThreeAttribute | undefined);
    const existing = this.morphMeshes.get(mesh);
    if (
      existing !== undefined &&
      this.isMorphCacheCompatible(existing, geometry, skinned, grouped, posVer, normVer, idxVer)
    ) {
      return this.refreshMorphStaging(existing, geometry, influences, skinned);
    }

    const packed = packGeometryVertices(geometry, skinned, 'triangle-list');
    const staging = new Float32Array(packed.vertices.length);
    applyMorphTargetsToStaging(
      geometry,
      influences,
      packed.vertices,
      staging,
      skinned ? 20 : 12,
      packed.vertexCount,
    );
    const indices = extractGeometryIndices(geometry, packed.vertexCount, false);
    const indexCount = indices?.length ?? 0;
    const submeshes = buildGeometrySubmeshes(geometry, packed.vertexCount, indexCount, grouped);
    const key = `three-morph-mesh-${this.nextId++}`;
    const res = this.renderer.ensureMesh({
      key,
      vertices: staging,
      skinned,
      indices,
      submeshes,
      boundsMin: packed.boundsMin,
      boundsMax: packed.boundsMax,
      label: geometry.name || `three.morph.${mesh.id}`,
    });
    if (!res.ok) return existing?.entry;
    if (existing !== undefined) {
      this.renderer.removeMesh(existing.entry.key);
      this.liveMeshKeys.delete(existing.entry.key);
    }
    this.liveMeshKeys.add(key);
    const rec = this.renderer.getMeshRecord(key);
    const entry: DirectMeshEntry = {
      key,
      meshId: res.value,
      skinned,
      vertexCount: packed.vertexCount,
      indexCount,
      isUint32Index: indices instanceof Uint32Array,
      submeshes: rec?.submeshes ?? [
        {
          firstIndex: 0,
          indexCount,
          baseVertex: 0,
          firstVertex: 0,
          vertexCount: packed.vertexCount,
        },
      ],
      boundsMin: packed.boundsMin,
      boundsMax: packed.boundsMax,
      posVersion: posVer,
      normVersion: normVer,
      uvVersion: attrVersion(attrs.uv as ThreeAttribute | undefined),
      idxVersion: idxVer,
      structuralVersion: (existing?.entry.structuralVersion ?? 0) + 1,
      lastCheckedEpoch: this.frameEpoch,
    };
    const lastWeights = new Float32Array(influences.length);
    for (let i = 0; i < influences.length; i++) lastWeights[i] = influences[i] ?? 0;
    this.morphMeshes.set(mesh, {
      entry,
      baseVertices: packed.vertices,
      stagingVertices: staging,
      lastWeights,
      geometry,
      skinned,
      grouped,
      posVersion: posVer,
      normVersion: normVer,
      idxVersion: idxVer,
    });
    return entry;
  }

  ensureEnvironmentCubemap(
    texture: Texture | null | undefined,
  ): { readonly textureId: TextureId; readonly mipCount: number } | undefined {
    if (texture == null) return undefined;
    const source = filteredEnvironmentSource(texture) ?? texture;
    const cached = this.envCubemaps.get(source);
    if (cached !== undefined && cached.version === source.version) {
      return { textureId: cached.textureId, mipCount: cached.mipCount };
    }
    if (source instanceof CubeTexture) {
      const texEntry = this.ensureTexture(source);
      if (texEntry === undefined) return undefined;
      const faces = source.image as readonly { width?: number; height?: number }[] | undefined;
      const dim = Math.max(1, Math.floor(faces?.[0]?.width ?? 1));
      const mipCount = Math.floor(Math.log2(dim)) + 1;
      this.envCubemaps.set(source, {
        key: texEntry.key,
        textureId: texEntry.textureId,
        mipCount,
        version: source.version,
        owned: false,
      });
      return { textureId: texEntry.textureId, mipCount };
    }
    const img = source.image as
      | { width?: number; height?: number; data?: ArrayBufferView }
      | null
      | undefined;
    if (img == null || img.data === undefined) return undefined;
    const srcW = Math.max(1, Math.floor(img.width ?? 0));
    const srcH = Math.max(1, Math.floor(img.height ?? 0));
    const isF32 = img.data instanceof Float32Array;
    const isU8 = img.data instanceof Uint8Array || img.data instanceof Uint8ClampedArray;
    if (!isF32 && !isU8) return undefined;
    const faceSize = 64;
    const mipCount = 7;
    const cubeBytes = bakeEquirectToCubemapRgba8(
      img.data as unknown as ArrayLike<number>,
      srcW,
      srcH,
      isF32 ? 255 : 1,
      faceSize,
    );
    const key = `three-env-cube-${this.nextId++}`;
    const res = this.renderer.ensureTexture({
      key,
      width: faceSize,
      height: faceSize,
      data: cubeBytes,
      format: TEXTURE_FORMAT_RGBA8_UNORM as TextureFormatCode,
      arrayLayerCount: 6,
      mipLevelCount: mipCount,
      generateMips: true,
      label: `three.env-cube.${source.id}`,
    });
    if (!res.ok) return undefined;
    if (cached?.owned) {
      this.renderer.removeTexture(cached.key);
      this.liveTextureKeys.delete(cached.key);
    }
    this.liveTextureKeys.add(key);
    this.envCubemaps.set(source, {
      key,
      textureId: res.value,
      mipCount,
      version: source.version,
      owned: true,
    });
    return { textureId: res.value, mipCount };
  }

  ensureTexture(texture: Texture | null | undefined): DirectTextureEntry | undefined {
    if (texture == null) return undefined;
    const texId = texture.id;
    const existing =
      texId >= 0 && texId < MAX_DENSE_ASSET_ID && this.texSourceById[texId] === texture
        ? this.texById[texId]
        : this.textures.get(texture);
    if (existing !== undefined && existing.lastCheckedEpoch === this.frameEpoch) {
      return existing;
    }
    if (existing !== undefined && (existing.external || existing.version === texture.version)) {
      existing.lastCheckedEpoch = this.frameEpoch;
      return existing;
    }
    if (texture.isRenderTargetTexture === true) return existing;
    const compressed = extractCompressedTexture(texture);
    const key = `three-tex-${this.nextId++}`;
    const res =
      compressed !== undefined
        ? this.renderer.ensureTexture({
            key,
            width: compressed.width,
            height: compressed.height,
            data: compressed.bytes,
            format: compressed.format,
            mipLevelCount: compressed.mipLevelCount,
            generateMips: false,
            label: texture.name || `three.ctex.${texture.id}`,
          })
        : (() => {
            const extracted = extractTexturePayload(texture);
            if (extracted === undefined) return undefined;
            return this.renderer.ensureTexture({
              key,
              width: extracted.width,
              height: extracted.height,
              data: extracted.data,
              format: extracted.format,
              arrayLayerCount: extracted.arrayLayerCount,
              generateMips: extracted.generateMips,
              label: texture.name || `three.tex.${texture.id}`,
            });
          })();
    if (res === undefined || !res.ok) return existing;
    if (existing !== undefined && !existing.external) {
      this.renderer.removeTexture(existing.key);
      this.liveTextureKeys.delete(existing.key);
    }
    this.liveTextureKeys.add(key);
    const entry: DirectTextureEntry = {
      key,
      textureId: res.value,
      version: texture.version,
      external: false,
      isDepthTexture: texture instanceof DepthTexture,
      lastCheckedEpoch: this.frameEpoch,
    };
    this.textures.set(texture, entry);
    if (texId >= 0 && texId < MAX_DENSE_ASSET_ID) {
      this.texById[texId] = entry;
      this.texSourceById[texId] = texture;
    }
    return entry;
  }

  /** Fast validation path when caller already holds the cached non-skinned `DirectMaterialEntry`. */
  validateCachedMaterialFast(
    entry: DirectMaterialEntry,
    material: Material,
  ): DirectMaterialEntry | undefined {
    if (entry.lastCheckedEpoch === this.frameEpoch) return entry;
    const reused = this.tryReuseMaterialEntry(entry, material, false, 'triangle-list');
    if (reused !== undefined) return reused;
    return this.ensureMaterial(material, false, 'triangle-list');
  }

  private selectMaterialCache(
    skinned: boolean,
    primitiveTopology: KernelPrimitiveTopology,
  ): WeakMap<Material, DirectMaterialEntry> {
    if (primitiveTopology !== 'triangle-list') {
      let map = this.primitiveMaterials.get(primitiveTopology);
      if (map === undefined) {
        map = new WeakMap<Material, DirectMaterialEntry>();
        this.primitiveMaterials.set(primitiveTopology, map);
      }
      return map;
    }
    return skinned ? this.skinnedMaterials : this.materials;
  }

  ensureMaterial(
    material: Material,
    skinned: boolean,
    primitiveTopology: KernelPrimitiveTopology = 'triangle-list',
  ): DirectMaterialEntry | undefined {
    const matId = material.id;
    const useDense =
      !skinned && primitiveTopology === 'triangle-list' && matId >= 0 && matId < MAX_DENSE_ASSET_ID;
    const cache = this.selectMaterialCache(skinned, primitiveTopology);
    const existing = useDense
      ? this.matSourceById[matId] === material
        ? this.matById[matId]
        : undefined
      : cache.get(material);
    if (existing !== undefined && existing.lastCheckedEpoch === this.frameEpoch) {
      return existing;
    }

    if (existing !== undefined) {
      const reused = this.tryReuseMaterialEntry(existing, material, skinned, primitiveTopology);
      if (reused !== undefined) return reused;
    }

    return this.registerNewMaterialEntry(
      material,
      skinned,
      primitiveTopology,
      existing,
      useDense,
      matId,
      cache,
    );
  }

  private registerNewMaterialEntry(
    material: Material,
    skinned: boolean,
    primitiveTopology: KernelPrimitiveTopology,
    existing: DirectMaterialEntry | undefined,
    useDense: boolean,
    matId: number,
    cache: WeakMap<Material, DirectMaterialEntry>,
  ): DirectMaterialEntry | undefined {
    const props = extractMaterialProps(material);
    const mapTex = this.ensureTexture(props.map);
    const normTex = this.ensureTexture(props.normalMap);
    const mrTex = this.ensureTexture(props.mrMap);
    const emTex = this.ensureTexture(props.emissiveMap);
    const aoTex = this.ensureTexture(props.aoMap);
    const samplerKey = this.ensureSamplerKeyForTexture(
      props.map ?? props.normalMap ?? props.mrMap ?? props.emissiveMap ?? props.aoMap,
    );

    const key = `three-mat-${this.nextId++}`;
    const input = this.buildMaterialInput(
      key,
      material,
      props,
      skinned,
      primitiveTopology,
      samplerKey,
      {
        mapTex,
        normTex,
        mrTex,
        emTex,
        aoTex,
      },
    );
    const res = this.renderer.ensureMaterial(input);
    if (!res.ok) return existing;

    if (existing !== undefined) {
      this.renderer.removeMaterial(existing.key);
      this.liveMaterialKeys.delete(existing.key);
    }
    this.liveMaterialKeys.add(key);
    const rec = this.renderer.getMaterialRecord(key);
    const entry: DirectMaterialEntry = {
      key,
      materialId: res.value,
      transparent: props.transparent,
      additive: props.additive,
      masked: props.masked,
      unlit: props.unlit,
      doubleSided: props.doubleSided,
      depthWrite: props.depthWrite,
      skinned,
      queue: rec?.queue ?? (props.transparent ? 3000 : props.masked ? 2450 : 2000),
      baseColor: [...props.baseColor],
      emissive: [...props.emissive],
      roughness: props.roughness,
      metallic: props.metallic,
      alphaCutoff: props.alphaCutoff,
      normalScale: props.normalScale,
      occlusionStrength: props.occlusionStrength,
      baseColorTexId: mapTex?.textureId,
      normalTexId: normTex?.textureId,
      mrTexId: mrTex?.textureId,
      emissiveTexId: emTex?.textureId,
      aoTexId: aoTex?.textureId,
      lastExternalTexVer: this.externalTexVersion,
      lastMap: props.map,
      lastMapVer: props.map != null ? props.map.version : -1,
      lastNormalMap: props.normalMap,
      lastNormalMapVer: props.normalMap != null ? props.normalMap.version : -1,
      lastMrMap: props.mrMap,
      lastMrMapVer: props.mrMap != null ? props.mrMap.version : -1,
      lastEmissiveMap: props.emissiveMap,
      lastEmissiveMapVer: props.emissiveMap != null ? props.emissiveMap.version : -1,
      lastAoMap: props.aoMap,
      lastAoMapVer: props.aoMap != null ? props.aoMap.version : -1,
      structuralVersion: (existing?.structuralVersion ?? 0) + 1,
      lastCheckedEpoch: this.frameEpoch,
    };
    cache.set(material, entry);
    if (useDense) {
      this.matById[matId] = entry;
      this.matSourceById[matId] = material;
    }
    return entry;
  }

  private tryReuseMaterialEntry(
    existing: DirectMaterialEntry,
    material: Material,
    skinned: boolean,
    primitiveTopology: KernelPrimitiveTopology,
  ): DirectMaterialEntry | undefined {
    const m = material as ThreeMaterialLike;
    const texturesClean = materialTextureRefsClean(existing, m, this.externalTexVersion);
    if (texturesClean) {
      if (
        !existingMaterialStructureMatches(
          existing,
          m,
          skinned,
          existing.baseColorTexId,
          existing.normalTexId,
          existing.mrTexId,
          existing.emissiveTexId,
          existing.aoTexId,
        )
      ) {
        return undefined;
      }
      existing.lastCheckedEpoch = this.frameEpoch;
      if (existingMaterialScalarsMatch(existing, m)) return existing;
      return this.refreshMaterialScalars(existing, material, m, skinned, primitiveTopology, true, {
        mapTex: undefined,
        normTex: undefined,
        mrTex: undefined,
        emTex: undefined,
        aoTex: undefined,
      });
    }
    const mrRef = m.roughnessMap ?? m.metalnessMap;
    const mapTex = m.map != null ? this.ensureTexture(m.map) : undefined;
    const normTex = m.normalMap != null ? this.ensureTexture(m.normalMap) : undefined;
    const mrTex = mrRef != null ? this.ensureTexture(mrRef) : undefined;
    const emTex = m.emissiveMap != null ? this.ensureTexture(m.emissiveMap) : undefined;
    const aoTex = m.aoMap != null ? this.ensureTexture(m.aoMap) : undefined;
    if (
      !existingMaterialStructureMatches(
        existing,
        m,
        skinned,
        mapTex?.textureId,
        normTex?.textureId,
        mrTex?.textureId,
        emTex?.textureId,
        aoTex?.textureId,
      )
    ) {
      return undefined;
    }
    recordMaterialTextureRefs(existing, m, this.externalTexVersion);
    existing.lastCheckedEpoch = this.frameEpoch;
    if (existingMaterialScalarsMatch(existing, m)) return existing;
    return this.refreshMaterialScalars(existing, material, m, skinned, primitiveTopology, false, {
      mapTex,
      normTex,
      mrTex,
      emTex,
      aoTex,
    });
  }

  private refreshMaterialScalars(
    existing: DirectMaterialEntry,
    material: Material,
    m: ThreeMaterialLike,
    skinned: boolean,
    primitiveTopology: KernelPrimitiveTopology,
    texturesClean: boolean,
    resolved: {
      mapTex: DirectTextureEntry | undefined;
      normTex: DirectTextureEntry | undefined;
      mrTex: DirectTextureEntry | undefined;
      emTex: DirectTextureEntry | undefined;
      aoTex: DirectTextureEntry | undefined;
    },
  ): DirectMaterialEntry {
    const mrRef = m.roughnessMap ?? m.metalnessMap;
    const tex = texturesClean
      ? {
          mapTex: m.map != null ? this.ensureTexture(m.map) : undefined,
          normTex: m.normalMap != null ? this.ensureTexture(m.normalMap) : undefined,
          mrTex: mrRef != null ? this.ensureTexture(mrRef) : undefined,
          emTex: m.emissiveMap != null ? this.ensureTexture(m.emissiveMap) : undefined,
          aoTex: m.aoMap != null ? this.ensureTexture(m.aoMap) : undefined,
        }
      : resolved;
    const props = extractMaterialProps(material);
    const input = this.buildMaterialInput(
      existing.key,
      material,
      props,
      skinned,
      primitiveTopology,
      undefined,
      tex,
    );
    this.renderer.ensureMaterial(input);
    existing.baseColor[0] = props.baseColor[0];
    existing.baseColor[1] = props.baseColor[1];
    existing.baseColor[2] = props.baseColor[2];
    existing.baseColor[3] = props.baseColor[3];
    existing.emissive[0] = props.emissive[0];
    existing.emissive[1] = props.emissive[1];
    existing.emissive[2] = props.emissive[2];
    existing.roughness = props.roughness;
    existing.metallic = props.metallic;
    existing.alphaCutoff = props.alphaCutoff;
    existing.normalScale = props.normalScale;
    existing.occlusionStrength = props.occlusionStrength;
    return existing;
  }

  private buildMaterialInput(
    key: string,
    material: Material,
    props: ExtractedMaterialProps,
    skinned: boolean,
    primitiveTopology: KernelPrimitiveTopology,
    samplerKey: string | undefined,
    tex: {
      readonly mapTex: DirectTextureEntry | undefined;
      readonly normTex: DirectTextureEntry | undefined;
      readonly mrTex: DirectTextureEntry | undefined;
      readonly emTex: DirectTextureEntry | undefined;
      readonly aoTex: DirectTextureEntry | undefined;
    },
  ): KernelStandardMaterialInput {
    return {
      key,
      baseColor: props.baseColor,
      emissive: props.emissive,
      roughness: props.roughness,
      metallic: props.metallic,
      normalScale: props.normalScale,
      occlusionStrength: props.occlusionStrength,
      alphaMode: props.transparent ? 'blend' : props.masked ? 'mask' : 'opaque',
      alphaCutoff: props.alphaCutoff,
      transparent: props.transparent,
      additive: props.additive,
      unlit: props.unlit,
      depthWrite: props.depthWrite,
      doubleSided: props.doubleSided,
      skinned,
      ...(primitiveTopology === 'triangle-list' ? {} : { primitiveTopology }),
      ...(samplerKey === undefined ? {} : { samplerKey }),
      ...(tex.mapTex?.external === true ? { flipYBaseColor: true } : {}),
      baseColorTextureKey: tex.mapTex?.key,
      normalTextureKey: tex.normTex?.key,
      metallicRoughnessTextureKey: tex.mrTex?.key,
      emissiveTextureKey: tex.emTex?.key,
      occlusionTextureKey: tex.aoTex?.key,
      label: material.name || `three.mat.${material.id}`,
    };
  }

  dispose(): void {
    for (const k of this.liveMaterialKeys) this.renderer.removeMaterial(k);
    for (const k of this.liveTextureKeys) this.renderer.removeTexture(k);
    for (const k of this.liveSamplerKeys) this.renderer.removeSampler(k);
    for (const k of this.liveMeshKeys) this.renderer.removeMesh(k);
    this.liveMaterialKeys.clear();
    this.liveTextureKeys.clear();
    this.liveSamplerKeys.clear();
    this.liveMeshKeys.clear();
    this.samplerIds.clear();
    this.primitiveMeshes.clear();
    this.primitiveMaterials.clear();
    this.spriteQuadEntry = undefined;
    this.meshById.length = 0;
    this.meshSourceById.length = 0;
    this.matById.length = 0;
    this.matSourceById.length = 0;
    this.texById.length = 0;
    this.texSourceById.length = 0;
  }
}
