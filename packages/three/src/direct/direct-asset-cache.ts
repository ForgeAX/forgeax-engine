// Direct-to-RenderKernel asset translator & versioned cache for Three.js geometries, textures, and materials.
// Translates Three CPU objects directly into RenderKernel GPU assets without ECS World or packages/render.

import {
  type KernelPrimitiveTopology,
  type KernelSamplerDesc,
  type KernelStandardMaterialInput,
  type KernelStandardMeshInput,
  type KernelStandardSceneRenderer,
  type KernelStandardSubmeshInput,
  type MaterialId,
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
  BackSide,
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

import { filteredEnvironmentSource } from '../environment-source';
import {
  type DirectNodeSurfacePlan,
  hasAuthoredSurfaceNodes,
  packDirectNodeSurfaceExtraParams,
  prepareDirectNodeSurface,
  readDirectNodeSurfaceTextures,
  snapshotSurfaceRoots,
  surfaceRootsMatchSnapshot,
} from './direct-node-surface';
import {
  type DirectCustomAttrMeshEntry,
  type DirectPointsAttrSpec,
  type DirectPointsMeshEntry,
  inspectGeometryAttributeLayout,
  inspectPointsGeometryLayout,
  packPointsGeometryAttributes,
  pointsVersionsMatch,
} from './direct-points-sprite';

export type { DirectCustomAttrMeshEntry, DirectPointsMeshEntry };

type ThreeAttribute = BufferAttribute | InterleavedBufferAttribute;

export interface DirectMeshEntry {
  readonly key: string;
  readonly record: NonNullable<ReturnType<KernelStandardSceneRenderer['getMeshRecord']>>;
  posVersion: number;
  normVersion: number;
  uvVersion: number;
  idxVersion: number;
  lastCheckedEpoch: number;
  stagingVertices?: Float32Array;
}

export interface DirectMaterialEntry extends ExtractedMaterialProps {
  readonly key: string;
  materialId: MaterialId;
  skinned: boolean;
  queue: number;
  textures: MaterialTextures;
  lastExternalTexVer: number;
  tslPlan?: DirectNodeSurfacePlan | undefined;
  tslExtraParams?: Float32Array | undefined;
  tslTexRefs?: readonly (Texture | undefined)[] | undefined;
  tslTexVers?: readonly number[] | undefined;
  tslFailedRootsSnapshot?: readonly unknown[] | undefined;
  lastCheckedEpoch: number;
}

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

function writeVertexTail(
  out: Float32Array,
  base: number,
  i: number,
  uv: ThreeAttribute | undefined,
  tan: ThreeAttribute | undefined,
  vCol: ThreeAttribute | undefined,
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
  } else if (vCol !== undefined) {
    out[base + 8] = vCol.getX(i);
    out[base + 9] = vCol.getY(i);
    out[base + 10] = vCol.getZ(i);
    out[base + 11] = 2;
  } else {
    out[base + 8] = 0;
    out[base + 9] = 0;
    out[base + 10] = 0;
    out[base + 11] = 0;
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
  const colorAttr = geometry.getAttribute('color') as ThreeAttribute | undefined;
  const col = primitiveTopology !== 'triangle-list' ? colorAttr : undefined;
  const triCol = primitiveTopology === 'triangle-list' ? colorAttr : undefined;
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
    writeVertexTail(out, base, i, uv, tan, triCol, skinIdx, skinWgt, skinned);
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

interface ExtractedMaterialProps {
  transparent: boolean;
  additive: boolean;
  masked: boolean;
  unlit: boolean;
  doubleSided: boolean;
  cullMode: 'back' | 'front' | 'none';
  fog: boolean;
  vertexColors: boolean;
  depthWrite: boolean;
  baseColor: [number, number, number, number];
  emissive: [number, number, number];
  roughness: number;
  metallic: number;
  alphaCutoff: number;
  normalScale: number;
  normalScaleY: number;
  occlusionStrength: number;
  envMapIntensity: number;
  uvTransform: [number, number, number, number, number, number];
}

type MaterialTexture =
  | DirectTextureEntry
  | {
      readonly source: Texture;
      readonly version: number;
      readonly key?: undefined;
      readonly textureId?: undefined;
      readonly external?: false;
    }
  | undefined;

interface MaterialTextures {
  readonly mapTex: MaterialTexture;
  readonly normTex: MaterialTexture;
  readonly mrTex: MaterialTexture;
  readonly emTex: MaterialTexture;
  readonly aoTex: MaterialTexture;
}

function resolveMaterialCullMode(
  material: Material,
  doubleSided: boolean,
): 'back' | 'front' | 'none' {
  if (doubleSided) return 'none';
  return material.side === BackSide ? 'front' : 'back';
}

function primaryMaterialTexture(m: ThreeMaterialLike): Texture | null | undefined {
  return m.map ?? m.normalMap ?? m.roughnessMap ?? m.metalnessMap ?? m.emissiveMap ?? m.aoMap;
}

function extractMaterialUvTransform(
  m: ThreeMaterialLike,
): [number, number, number, number, number, number] {
  const tex = primaryMaterialTexture(m);
  if (tex == null) return [1, 0, 0, 1, 0, 0];
  if (tex.matrixAutoUpdate) tex.updateMatrix();
  const e = tex.matrix.elements;
  return [e[0] ?? 1, e[1] ?? 0, e[3] ?? 0, e[4] ?? 1, e[6] ?? 0, e[7] ?? 0];
}

function materialUvTransformMatches(
  prev: readonly [number, number, number, number, number, number],
  m: ThreeMaterialLike,
): boolean {
  const tex = primaryMaterialTexture(m);
  if (tex == null) {
    return (
      prev[0] === 1 &&
      prev[1] === 0 &&
      prev[2] === 0 &&
      prev[3] === 1 &&
      prev[4] === 0 &&
      prev[5] === 0
    );
  }
  if (tex.matrixAutoUpdate) tex.updateMatrix();
  const e = tex.matrix.elements;
  return (
    prev[0] === e[0] &&
    prev[1] === e[1] &&
    prev[2] === e[3] &&
    prev[3] === e[4] &&
    prev[4] === e[6] &&
    prev[5] === e[7]
  );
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

function extractMaterialStateFlags(material: Material, m: ThreeMaterialLike) {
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
  return {
    alphaCutoff,
    transparent,
    additive,
    masked,
    unlit,
    doubleSided,
    cullMode: resolveMaterialCullMode(material, doubleSided),
    fog: m.fog !== false,
    vertexColors: material.vertexColors === true,
    depthWrite: material.depthWrite,
  };
}

function extractMaterialProps(material: Material): ExtractedMaterialProps {
  const m = material as ThreeMaterialLike;
  const col = m.color !== undefined ? tempColor.copy(m.color) : tempColor.setRGB(1, 1, 1);
  const opacity = Number.isFinite(material.opacity)
    ? Math.max(0, Math.min(1, material.opacity))
    : 1;
  const emIntensity = m.emissiveIntensity ?? 1;
  const em = m.emissive;
  const flags = extractMaterialStateFlags(material, m);
  const nsX = m.normalScale?.x ?? 1.0;
  const nsY = m.normalScale?.y ?? nsX;
  return {
    baseColor: [col.r, col.g, col.b, opacity],
    emissive:
      em !== undefined ? [em.r * emIntensity, em.g * emIntensity, em.b * emIntensity] : [0, 0, 0],
    roughness: m.roughness ?? 0.5,
    metallic: m.metalness ?? 0.0,
    ...flags,
    normalScale: nsX,
    normalScaleY: nsY,
    occlusionStrength: m.aoMapIntensity ?? 1.0,
    envMapIntensity: m.envMapIntensity ?? 1.0,
    uvTransform: extractMaterialUvTransform(m),
  };
}

type ThreeMaterialLike = Material & {
  color?: Color;
  emissive?: Color;
  emissiveIntensity?: number;
  roughness?: number;
  metalness?: number;
  normalScale?: { x?: number; y?: number };
  aoMapIntensity?: number;
  envMapIntensity?: number;
  fog?: boolean;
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
  textures: MaterialTextures | undefined,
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
  const cullMode = resolveMaterialCullMode(m, doubleSided);
  if (
    existing.transparent !== transparent ||
    existing.additive !== additive ||
    existing.masked !== masked ||
    existing.unlit !== unlit ||
    existing.doubleSided !== doubleSided ||
    existing.cullMode !== cullMode ||
    existing.depthWrite !== m.depthWrite ||
    existing.skinned !== skinned
  ) {
    return false;
  }
  return (
    textures === undefined ||
    (existing.textures.mapTex?.textureId === textures.mapTex?.textureId &&
      existing.textures.normTex?.textureId === textures.normTex?.textureId &&
      existing.textures.mrTex?.textureId === textures.mrTex?.textureId &&
      existing.textures.emTex?.textureId === textures.emTex?.textureId &&
      existing.textures.aoTex?.textureId === textures.aoTex?.textureId)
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

function bindingMatches(source: Texture | null | undefined, bound: MaterialTexture): boolean {
  if (source == null) return bound === undefined;
  return source === bound?.source && (bound.external === true || source.version === bound.version);
}

function materialTextureRefsClean(
  existing: DirectMaterialEntry,
  m: ThreeMaterialLike,
  externalTexVersion: number,
): boolean {
  const bound = existing.textures;
  return (
    externalTexVersion === existing.lastExternalTexVer &&
    bindingMatches(m.map, bound.mapTex) &&
    bindingMatches(m.normalMap, bound.normTex) &&
    bindingMatches(m.roughnessMap ?? m.metalnessMap, bound.mrTex) &&
    bindingMatches(m.emissiveMap, bound.emTex) &&
    bindingMatches(m.aoMap, bound.aoTex)
  );
}

function existingMaterialScalarsMatch(
  existing: DirectMaterialEntry,
  m: ThreeMaterialLike,
): boolean {
  if (!existingMaterialColorMatches(existing, m)) return false;
  const nsX = m.normalScale?.x ?? 1.0;
  const nsY = m.normalScale?.y ?? nsX;
  return (
    existing.roughness === (m.roughness ?? 0.5) &&
    existing.metallic === (m.metalness ?? 0.0) &&
    existing.alphaCutoff === (m.alphaTest > 0 ? m.alphaTest : 0) &&
    existing.normalScale === nsX &&
    existing.normalScaleY === nsY &&
    existing.occlusionStrength === (m.aoMapIntensity ?? 1.0) &&
    existing.envMapIntensity === (m.envMapIntensity ?? 1.0) &&
    existing.fog === (m.fog !== false) &&
    existing.vertexColors === (m.vertexColors === true) &&
    materialUvTransformMatches(existing.uvTransform, m)
  );
}

interface DirectMorphMeshState {
  readonly entry: DirectMeshEntry;
  readonly baseVertices: Float32Array;
  readonly stagingVertices: Float32Array;
  lastWeights: Float64Array;
  readonly geometry: BufferGeometry;
  readonly grouped: boolean;
}

interface DirectEnvCubemapEntry {
  readonly key: string;
  readonly textureId: TextureId;
  readonly mipCount: number;
  readonly version: number;
  readonly owned: boolean;
}

function morphWeightsMatch(weights: readonly number[], snap: Float64Array): boolean {
  if (weights.length !== snap.length) return false;
  for (let i = 0; i < weights.length; i++) {
    if (snap[i] !== weights[i]) return false;
  }
  return true;
}

/** The other packed channels are immutable across morph weight updates. */
function morphBaseVertices(vertices: Float32Array, stride: number, count: number): Float32Array {
  const base = new Float32Array(count * 6);
  for (let i = 0; i < count; i++) {
    for (let lane = 0; lane < 6; lane++) base[i * 6 + lane] = vertices[i * stride + lane] as number;
  }
  return base;
}

function applyMorphTargetsToStaging(
  geometry: BufferGeometry,
  weights: readonly number[],
  base: Float32Array,
  staging: Float32Array,
  stride: number,
  vertexCount: number,
): void {
  const positions = geometry.morphAttributes.position;
  const normals = geometry.morphAttributes.normal;
  if (positions === undefined) return;
  const relative = geometry.morphTargetsRelative;
  const active = Math.min(weights.length, positions.length);
  for (let i = 0, off = 0, rest = 0; i < vertexCount; i++, off += stride, rest += 6) {
    let x = base[rest] as number,
      y = base[rest + 1] as number,
      z = base[rest + 2] as number;
    let nx = base[rest + 3] as number,
      ny = base[rest + 4] as number,
      nz = base[rest + 5] as number;
    const bx = relative ? 0 : x,
      by = relative ? 0 : y,
      bz = relative ? 0 : z;
    const bnx = relative ? 0 : nx,
      bny = relative ? 0 : ny,
      bnz = relative ? 0 : nz;
    for (let m = 0; m < active; m++) {
      const w = weights[m] ?? 0;
      const position = positions[m];
      if (w === 0 || position === undefined || i >= position.count) continue;
      x = Math.fround(x + (position.getX(i) - bx) * w);
      y = Math.fround(y + (position.getY(i) - by) * w);
      z = Math.fround(z + (position.getZ(i) - bz) * w);
      const normal = normals?.[m];
      if (normal !== undefined && i < normal.count) {
        nx = Math.fround(nx + (normal.getX(i) - bnx) * w);
        ny = Math.fround(ny + (normal.getY(i) - bny) * w);
        nz = Math.fround(nz + (normal.getZ(i) - bnz) * w);
      }
    }
    staging[off] = x;
    staging[off + 1] = y;
    staging[off + 2] = z;
    staging[off + 3] = nx;
    staging[off + 4] = ny;
    staging[off + 5] = nz;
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

function bakeEquirectToCubemapRgba16F(
  srcData: Float32Array | Uint16Array,
  srcW: number,
  srcH: number,
  isHalfFloat: boolean,
  faceSize: number,
): Uint8Array {
  const channels = Math.max(1, Math.min(4, Math.floor(srcData.length / Math.max(1, srcW * srcH))));
  const out = new Uint16Array(6 * faceSize * faceSize * 4);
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
        const eu = Math.atan2(dz * invLen, dx * invLen) * inv2Pi + 0.5;
        const ev = Math.acos(Math.max(-1, Math.min(1, dy * invLen))) * invPi;
        const sx = Math.max(0, Math.min(srcW - 1, Math.floor(eu * srcW)));
        const sy = Math.max(0, Math.min(srcH - 1, Math.floor(ev * srcH)));
        const sIdx = (sy * srcW + sx) * channels;
        const dIdx = faceBase + (y * faceSize + x) * 4;
        if (isHalfFloat) {
          const r = srcData[sIdx] ?? 0;
          out[dIdx] = r;
          out[dIdx + 1] = channels >= 2 ? (srcData[sIdx + 1] ?? r) : r;
          out[dIdx + 2] = channels >= 3 ? (srcData[sIdx + 2] ?? r) : r;
          out[dIdx + 3] = 0x3c00;
        } else {
          const r = srcData[sIdx] ?? 0;
          const g = channels >= 2 ? (srcData[sIdx + 1] ?? r) : r;
          const b = channels >= 3 ? (srcData[sIdx + 2] ?? r) : r;
          out[dIdx] = float32ToFloat16(r);
          out[dIdx + 1] = float32ToFloat16(g);
          out[dIdx + 2] = float32ToFloat16(b);
          out[dIdx + 3] = 0x3c00;
        }
      }
    }
  }
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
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

function bakeEquirectCubemapPayload(
  img: { width?: number; height?: number; data?: ArrayBufferView } | null | undefined,
):
  | {
      readonly faceSize: number;
      readonly mipCount: number;
      readonly format: TextureFormatCode;
      readonly data: Uint8Array;
    }
  | undefined {
  if (img == null || img.data === undefined) return undefined;
  const srcW = Math.max(1, Math.floor(img.width ?? 0));
  const srcH = Math.max(1, Math.floor(img.height ?? 0));
  if (img.data instanceof Float32Array || img.data instanceof Uint16Array) {
    const faceSize = 128;
    return {
      faceSize,
      mipCount: 8,
      format: TEXTURE_FORMAT_RGBA16_FLOAT as TextureFormatCode,
      data: bakeEquirectToCubemapRgba16F(
        img.data,
        srcW,
        srcH,
        img.data instanceof Uint16Array,
        faceSize,
      ),
    };
  }
  if (img.data instanceof Uint8Array || img.data instanceof Uint8ClampedArray) {
    const faceSize = 64;
    return {
      faceSize,
      mipCount: 7,
      format: TEXTURE_FORMAT_RGBA8_UNORM as TextureFormatCode,
      data: bakeEquirectToCubemapRgba8(
        img.data as unknown as ArrayLike<number>,
        srcW,
        srcH,
        1,
        faceSize,
      ),
    };
  }
  return undefined;
}

export class ThreeDirectAssetCache {
  private readonly renderer: KernelStandardSceneRenderer;
  private readonly meshes = new WeakMap<BufferGeometry, DirectMeshEntry>();
  private readonly groupedMeshes = new WeakMap<BufferGeometry, DirectMeshEntry>();
  private readonly skinnedMeshes = new WeakMap<BufferGeometry, DirectMeshEntry>();
  private readonly skinnedGroupedMeshes = new WeakMap<BufferGeometry, DirectMeshEntry>();
  private readonly primitiveMeshes = new Map<string, WeakMap<BufferGeometry, DirectMeshEntry>>();
  private readonly customPointsMeshes = new WeakMap<
    BufferGeometry,
    {
      entry: DirectMeshEntry;
      layoutKey: string;
      strideFloats: number;
      totalPoints: number;
      specs: readonly DirectPointsAttrSpec[];
      inputLocations: Readonly<Record<string, number>>;
      vertexBufferLayout: GPUVertexBufferLayout;
      staging: Float32Array;
      lastCheckedEpoch: number;
    }
  >();
  private readonly customAttrMeshes = new WeakMap<
    BufferGeometry,
    {
      entry: DirectMeshEntry;
      layoutKey: string;
      strideFloats: number;
      totalVertices: number;
      idxVersion: number;
      specs: readonly DirectPointsAttrSpec[];
      inputLocations: Readonly<Record<string, number>>;
      vertexBufferLayout: GPUVertexBufferLayout;
      staging: Float32Array;
      lastCheckedEpoch: number;
    }
  >();
  private readonly morphMeshes = new WeakMap<Mesh, DirectMorphMeshState>();
  private readonly envCubemaps = new WeakMap<Texture, DirectEnvCubemapEntry>();
  private spriteQuadEntry: DirectMeshEntry | undefined;
  private shadowCasterDummyMat: DirectMaterialEntry | undefined;
  private readonly textures = new WeakMap<Texture, DirectTextureEntry>();
  private readonly materials = new WeakMap<Material, DirectMaterialEntry>();
  private readonly skinnedMaterials = new WeakMap<Material, DirectMaterialEntry>();
  private readonly primitiveMaterials = new Map<
    KernelPrimitiveTopology,
    WeakMap<Material, DirectMaterialEntry>
  >();
  private readonly registeredTslShaders = new Set<string>();
  private nextId = 1;
  private frameEpoch = 0;
  private elapsedSeconds = 0;
  private externalTexVersion = 0;

  constructor(renderer: KernelStandardSceneRenderer) {
    this.renderer = renderer;
  }

  /** Current per-frame validation epoch used by scene sinks for zero-call fast-path hits. */
  get currentEpoch(): number {
    return this.frameEpoch;
  }

  /** Updates elapsed time (seconds) exposed to TSL `time` nodes on direct-kernel. */
  setFrameTime(seconds: number): void {
    this.elapsedSeconds = seconds;
  }

  /** Monotonic counter incremented whenever an external RenderTarget texture is bound or unbound. */
  get externalTextureVersion(): number {
    return this.externalTexVersion;
  }

  /** Advances the per-frame deduplication epoch so shared geometries/materials/textures are validated at most once per frame. */
  beginFrameEpoch(): void {
    this.frameEpoch += 1;
  }

  /** Registers an externally owned GPU TextureId (e.g., an offscreen RenderTarget color or depth texture). */
  bindRenderTargetTexture(
    texture: Texture,
    textureId: TextureId,
    isDepthTexture = false,
    mipLevelCount?: number,
  ): void {
    const existing = this.textures.get(texture);
    const key = existing?.key ?? `three-rt-tex-${this.nextId++}`;
    this.renderer.registerExternalTexture(key, textureId);
    const entry: DirectTextureEntry = {
      source: texture,
      key,
      textureId,
      version: texture.version,
      external: true,
      isDepthTexture: isDepthTexture || texture instanceof DepthTexture,
      mipLevelCount,
      lastCheckedEpoch: this.frameEpoch,
    };
    this.textures.set(texture, entry);
    this.envCubemaps.delete(texture);
    this.externalTexVersion += 1;
  }

  unbindRenderTargetTexture(texture: Texture): void {
    const existing = this.textures.get(texture);
    if (existing === undefined || !existing.external) return;
    this.renderer.unregisterExternalTexture(existing.key);
    this.textures.delete(texture);
    this.envCubemaps.delete(texture);
    this.externalTexVersion += 1;
  }

  ensureSamplerKeyForTexture(texture: Texture | null | undefined): string | undefined {
    if (texture == null) return undefined;
    const spec = buildSamplerSpecForTexture(texture);
    if (this.renderer.getSamplerId(spec.key) !== undefined) return spec.key;
    const res = this.renderer.ensureSampler(spec.key, spec.desc);
    if (!res.ok) return undefined;
    return spec.key;
  }

  ensureSamplerIdForTexture(texture: Texture | null | undefined): SamplerId | undefined {
    const key = this.ensureSamplerKeyForTexture(texture);
    return key === undefined ? undefined : this.renderer.getSamplerId(key);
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
    this.spriteQuadEntry = this.registerMesh(
      {
        key,
        vertices,
        indices,
        boundsMin: [-0.5, -0.5, -0.01],
        boundsMax: [0.5, 0.5, 0.01],
        label: 'three.sprite.unit-quad',
      },
      0,
      0,
      0,
      0,
    );
    return this.spriteQuadEntry;
  }

  ensureShadowCasterDummyMaterial(): DirectMaterialEntry | undefined {
    if (this.shadowCasterDummyMat !== undefined) return this.shadowCasterDummyMat;
    const key = 'three-shadow-caster-dummy';
    const res = this.renderer.ensureMaterial({
      key,
      baseColor: [1, 1, 1, 1],
      roughness: 1,
      metallic: 0,
      queue: 5050,
      label: 'three.shadow-caster-only',
    });
    if (!res.ok) return undefined;
    this.shadowCasterDummyMat = {
      key,
      materialId: res.value,
      skinned: false,
      queue: 5050,
      baseColor: [1, 1, 1, 1],
      emissive: [0, 0, 0],
      roughness: 1,
      metallic: 0,
      alphaCutoff: 0,
      transparent: false,
      additive: false,
      masked: false,
      unlit: false,
      doubleSided: false,
      cullMode: 'back',
      fog: false,
      vertexColors: false,
      depthWrite: true,
      normalScale: 1,
      normalScaleY: 1,
      occlusionStrength: 1,
      envMapIntensity: 0,
      uvTransform: [1, 0, 0, 1, 0, 0],
      textures: {
        mapTex: undefined,
        normTex: undefined,
        mrTex: undefined,
        emTex: undefined,
        aoTex: undefined,
      },
      lastExternalTexVer: this.externalTexVersion,
      lastCheckedEpoch: this.frameEpoch,
    };
    return this.shadowCasterDummyMat;
  }

  private registerMesh(
    input: KernelStandardMeshInput & { readonly key: string },
    posVersion: number,
    normVersion: number,
    uvVersion: number,
    idxVersion: number,
  ): DirectMeshEntry | undefined {
    if (!this.renderer.ensureMesh(input).ok) return undefined;
    const record = this.renderer.getMeshRecord(input.key);
    if (record === undefined) return undefined;
    return {
      key: input.key,
      record,
      posVersion,
      normVersion,
      uvVersion,
      idxVersion,
      lastCheckedEpoch: this.frameEpoch,
    };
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

  ensureMesh(
    geometry: BufferGeometry,
    skinned: boolean,
    useGroups = false,
    topology: KernelPrimitiveTopology = 'triangle-list',
    closeLineLoop = false,
  ): DirectMeshEntry | undefined {
    const grouped = topology === 'triangle-list' && useGroups && geometry.groups.length > 0;
    const cache = this.selectMeshWeakMap(skinned, grouped, topology, closeLineLoop);
    const existing = cache.get(geometry);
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
      cache,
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
    cache: WeakMap<BufferGeometry, DirectMeshEntry>,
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
      existing.record.vertexCount === packed.vertexCount &&
      existing.record.indexCount === indexCount
    ) {
      existing.stagingVertices = packed.vertices;
      const upd = this.renderer.updateMeshVertices(existing.key, packed.vertices, packed);
      if (upd.ok && upd.value) {
        existing.posVersion = posVer;
        existing.normVersion = normVer;
        existing.uvVersion = uvVer;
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
    const entry = this.registerMesh(
      {
        key,
        vertices: packed.vertices,
        skinned,
        topology,
        indices,
        submeshes,
        boundsMin: packed.boundsMin,
        boundsMax: packed.boundsMax,
        label: geometry.name || `three.geo.${geometry.id}`,
      },
      posVer,
      normVer,
      uvVer,
      idxVer,
    );
    if (entry === undefined) return existing;
    if (existing !== undefined) this.renderer.removeMesh(existing.key);
    cache.set(geometry, entry);
    return entry;
  }

  ensureCustomPointsMesh(geometry: BufferGeometry): DirectPointsMeshEntry | undefined {
    const drawStart = Math.max(0, Math.floor(geometry.drawRange.start));
    const drawCountRaw = geometry.drawRange.count;
    const existing = this.customPointsMeshes.get(geometry);
    if (existing !== undefined && existing.lastCheckedEpoch === this.frameEpoch) {
      const pointCount = Math.max(0, Math.min(existing.totalPoints - drawStart, drawCountRaw));
      return {
        meshEntry: existing.entry,
        layoutKey: existing.layoutKey,
        inputLocations: existing.inputLocations,
        vertexBufferLayout: existing.vertexBufferLayout,
        pointCount,
        firstPoint: drawStart,
      };
    }

    const inspected = inspectPointsGeometryLayout(geometry);
    if (inspected === undefined) return undefined;
    const { layout, totalPoints } = inspected;
    const pointCount = Math.max(0, Math.min(totalPoints - drawStart, drawCountRaw));

    if (
      existing !== undefined &&
      existing.totalPoints === totalPoints &&
      existing.layoutKey === layout.layoutKey
    ) {
      if (pointsVersionsMatch(existing.specs, layout.specs)) {
        existing.lastCheckedEpoch = this.frameEpoch;
        return {
          meshEntry: existing.entry,
          layoutKey: existing.layoutKey,
          inputLocations: existing.inputLocations,
          vertexBufferLayout: existing.vertexBufferLayout,
          pointCount,
          firstPoint: drawStart,
        };
      }
      const packed = packPointsGeometryAttributes(
        layout.specs,
        layout.strideFloats,
        totalPoints,
        existing.staging,
      );
      existing.staging = packed;
      const upd = this.renderer.updateMeshVertices(existing.entry.key, packed);
      if (upd.ok && upd.value) {
        existing.specs = layout.specs;
        existing.lastCheckedEpoch = this.frameEpoch;
        return {
          meshEntry: existing.entry,
          layoutKey: existing.layoutKey,
          inputLocations: existing.inputLocations,
          vertexBufferLayout: existing.vertexBufferLayout,
          pointCount,
          firstPoint: drawStart,
        };
      }
    }

    const packed = packPointsGeometryAttributes(layout.specs, layout.strideFloats, totalPoints);
    const key = `three-pts-${geometry.id}-${this.nextId++}`;
    const entry = this.registerMesh(
      {
        key,
        vertices: packed,
        vertexStrideFloats: layout.strideFloats,
        boundsMin: [-1e4, -1e4, -1e4],
        boundsMax: [1e4, 1e4, 1e4],
        label: geometry.name || `three.pts.${geometry.id}`,
      },
      0,
      0,
      0,
      0,
    );
    if (entry === undefined) return undefined;
    if (existing !== undefined) this.renderer.removeMesh(existing.entry.key);
    this.customPointsMeshes.set(geometry, {
      entry,
      layoutKey: layout.layoutKey,
      strideFloats: layout.strideFloats,
      totalPoints,
      specs: layout.specs,
      inputLocations: layout.inputLocations,
      vertexBufferLayout: layout.vertexBufferLayout,
      staging: packed,
      lastCheckedEpoch: this.frameEpoch,
    });
    return {
      meshEntry: entry,
      layoutKey: layout.layoutKey,
      inputLocations: layout.inputLocations,
      vertexBufferLayout: layout.vertexBufferLayout,
      pointCount,
      firstPoint: drawStart,
    };
  }

  ensureCustomAttributeMesh(
    geometry: BufferGeometry,
    grouped = false,
  ): DirectCustomAttrMeshEntry | undefined {
    const existing = this.customAttrMeshes.get(geometry);
    if (existing !== undefined && existing.lastCheckedEpoch === this.frameEpoch) {
      return {
        meshEntry: existing.entry,
        layoutKey: existing.layoutKey,
        inputLocations: existing.inputLocations,
        vertexBufferLayout: existing.vertexBufferLayout,
      };
    }

    const inspected = inspectGeometryAttributeLayout(geometry, 'vertex');
    if (inspected === undefined) return undefined;
    const { layout, totalPoints: totalVertices } = inspected;
    const idxAttr = geometry.getIndex();
    const idxVer = idxAttr !== null ? ((idxAttr as { version?: number }).version ?? 0) : -1;

    if (
      existing !== undefined &&
      existing.totalVertices === totalVertices &&
      existing.idxVersion === idxVer &&
      existing.layoutKey === layout.layoutKey
    ) {
      if (pointsVersionsMatch(existing.specs, layout.specs)) {
        existing.lastCheckedEpoch = this.frameEpoch;
        return {
          meshEntry: existing.entry,
          layoutKey: existing.layoutKey,
          inputLocations: existing.inputLocations,
          vertexBufferLayout: existing.vertexBufferLayout,
        };
      }
      const packed = packPointsGeometryAttributes(
        layout.specs,
        layout.strideFloats,
        totalVertices,
        existing.staging,
      );
      existing.staging = packed;
      const upd = this.renderer.updateMeshVertices(existing.entry.key, packed);
      if (upd.ok && upd.value) {
        existing.specs = layout.specs;
        existing.lastCheckedEpoch = this.frameEpoch;
        return {
          meshEntry: existing.entry,
          layoutKey: existing.layoutKey,
          inputLocations: existing.inputLocations,
          vertexBufferLayout: existing.vertexBufferLayout,
        };
      }
    }

    const packed = packPointsGeometryAttributes(layout.specs, layout.strideFloats, totalVertices);
    const indices = extractGeometryIndices(geometry, totalVertices, false);
    const indexCount = indices?.length ?? 0;
    const submeshes = buildGeometrySubmeshes(geometry, totalVertices, indexCount, grouped);
    const key = `three-cattr-${geometry.id}-${this.nextId++}`;
    const entry = this.registerMesh(
      {
        key,
        vertices: packed,
        vertexStrideFloats: layout.strideFloats,
        indices,
        submeshes,
        boundsMin: [-1e4, -1e4, -1e4],
        boundsMax: [1e4, 1e4, 1e4],
        label: geometry.name || `three.cattr.${geometry.id}`,
      },
      0,
      0,
      0,
      idxVer,
    );
    if (entry === undefined) return undefined;
    if (existing !== undefined) this.renderer.removeMesh(existing.entry.key);
    this.customAttrMeshes.set(geometry, {
      entry,
      layoutKey: layout.layoutKey,
      strideFloats: layout.strideFloats,
      totalVertices,
      idxVersion: idxVer,
      specs: layout.specs,
      inputLocations: layout.inputLocations,
      vertexBufferLayout: layout.vertexBufferLayout,
      staging: packed,
      lastCheckedEpoch: this.frameEpoch,
    });
    return {
      meshEntry: entry,
      layoutKey: layout.layoutKey,
      inputLocations: layout.inputLocations,
      vertexBufferLayout: layout.vertexBufferLayout,
    };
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
      existing.entry.record.skinned === skinned &&
      existing.grouped === grouped &&
      existing.entry.posVersion === posVer &&
      existing.entry.normVersion === normVer &&
      existing.entry.idxVersion === idxVer
    );
  }

  private refreshMorphStaging(
    existing: DirectMorphMeshState,
    geometry: BufferGeometry,
    influences: readonly number[],
    skinned: boolean,
  ): DirectMeshEntry | undefined {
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
      existing.entry.record.vertexCount,
    );
    const updated = this.renderer.updateMeshVertices(existing.entry.key, existing.stagingVertices);
    if (!updated.ok || !updated.value) return undefined;
    if (existing.lastWeights.length !== influences.length)
      existing.lastWeights = new Float64Array(influences.length);
    existing.lastWeights.set(influences);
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
      const updated = this.refreshMorphStaging(existing, geometry, influences, skinned);
      if (updated !== undefined) return updated;
    }

    const packed = packGeometryVertices(geometry, skinned, 'triangle-list');
    const staging = packed.vertices;
    const baseVertices = morphBaseVertices(staging, skinned ? 20 : 12, packed.vertexCount);
    applyMorphTargetsToStaging(
      geometry,
      influences,
      baseVertices,
      staging,
      skinned ? 20 : 12,
      packed.vertexCount,
    );
    const indices = extractGeometryIndices(geometry, packed.vertexCount, false);
    const indexCount = indices?.length ?? 0;
    const submeshes = buildGeometrySubmeshes(geometry, packed.vertexCount, indexCount, grouped);
    const key = `three-morph-mesh-${this.nextId++}`;
    const entry = this.registerMesh(
      {
        key,
        vertices: staging,
        skinned,
        indices,
        submeshes,
        boundsMin: packed.boundsMin,
        boundsMax: packed.boundsMax,
        label: geometry.name || `three.morph.${mesh.id}`,
      },
      posVer,
      normVer,
      attrVersion(attrs.uv as ThreeAttribute | undefined),
      idxVer,
    );
    if (entry === undefined) return existing?.entry;
    if (existing !== undefined) this.renderer.removeMesh(existing.entry.key);
    this.morphMeshes.set(mesh, {
      entry,
      baseVertices,
      stagingVertices: staging,
      lastWeights: Float64Array.from(influences),
      geometry,
      grouped,
    });
    return entry;
  }

  registerEnvironmentCubemap(
    source: Texture,
    faceSize: number,
    rgba16fBytes: Uint8Array,
  ): { readonly textureId: TextureId; readonly mipCount: number } | undefined {
    const dim = Math.max(1, Math.floor(faceSize));
    const mipCount = Math.floor(Math.log2(dim)) + 1;
    const key = `three-env-cube-${this.nextId++}`;
    const res = this.renderer.ensureTexture({
      key,
      width: dim,
      height: dim,
      data: rgba16fBytes,
      format: TEXTURE_FORMAT_RGBA16_FLOAT as TextureFormatCode,
      arrayLayerCount: 6,
      mipLevelCount: mipCount,
      generateMips: true,
      label: `three.env-cube.captured.${source.id}`,
    });
    if (!res.ok) return undefined;
    const cached = this.envCubemaps.get(source);
    if (cached?.owned) {
      this.renderer.removeTexture(cached.key);
    }
    this.envCubemaps.set(source, {
      key,
      textureId: res.value,
      mipCount,
      version: source.version,
      owned: true,
    });
    return { textureId: res.value, mipCount };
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
    if (
      source instanceof CubeTexture ||
      (source as { readonly isCubeTexture?: boolean }).isCubeTexture === true
    ) {
      const texEntry = this.ensureTexture(source);
      if (texEntry === undefined) return undefined;
      const faces = source.image as
        | readonly { width?: number; height?: number }[]
        | { width?: number; height?: number }
        | undefined;
      const dim = Math.max(
        1,
        Math.floor(
          Array.isArray(faces)
            ? (faces[0]?.width ?? 1)
            : ((faces as { width?: number } | undefined)?.width ?? 1),
        ),
      );
      const mipCount = texEntry.mipLevelCount ?? Math.floor(Math.log2(dim)) + 1;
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
    const baked = bakeEquirectCubemapPayload(img);
    if (baked === undefined) return undefined;
    const key = `three-env-cube-${this.nextId++}`;
    const res = this.renderer.ensureTexture({
      key,
      width: baked.faceSize,
      height: baked.faceSize,
      data: baked.data,
      format: baked.format,
      arrayLayerCount: 6,
      mipLevelCount: baked.mipCount,
      generateMips: true,
      label: `three.env-cube.${source.id}`,
    });
    if (!res.ok) return undefined;
    if (cached?.owned) {
      this.renderer.removeTexture(cached.key);
    }
    this.envCubemaps.set(source, {
      key,
      textureId: res.value,
      mipCount: baked.mipCount,
      version: source.version,
      owned: true,
    });
    return { textureId: res.value, mipCount: baked.mipCount };
  }

  ensureTexture(texture: Texture | null | undefined): DirectTextureEntry | undefined {
    if (texture == null) return undefined;
    const existing = this.textures.get(texture);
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
    }
    const entry: DirectTextureEntry = {
      source: texture,
      key,
      textureId: res.value,
      version: texture.version,
      external: false,
      isDepthTexture: texture instanceof DepthTexture,
      lastCheckedEpoch: this.frameEpoch,
    };
    this.textures.set(texture, entry);
    return entry;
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
    const cache = this.selectMaterialCache(skinned, primitiveTopology);
    const existing = cache.get(material);
    if (existing !== undefined && existing.lastCheckedEpoch === this.frameEpoch) {
      return existing;
    }

    const m = material as ThreeMaterialLike;
    let textures: MaterialTextures | undefined;
    if (existing !== undefined) {
      const tslState = this.checkTslReuseState(existing, material, primitiveTopology);
      if (tslState !== 'incompatible') {
        if (!materialTextureRefsClean(existing, m, this.externalTexVersion)) {
          textures = this.resolveMaterialTextures(m);
        }
        if (existingMaterialStructureMatches(existing, m, skinned, textures)) {
          if (textures !== undefined) {
            existing.textures = textures;
            existing.lastExternalTexVer = this.externalTexVersion;
          }
          existing.lastCheckedEpoch = this.frameEpoch;
          if (tslState === 'dirty-params' || !existingMaterialScalarsMatch(existing, m)) {
            const refreshTex = this.resolveEffectiveMaterialTextures(
              m,
              existing.textures,
              existing.tslTexRefs,
            );
            this.refreshMaterialScalars(existing, m, skinned, primitiveTopology, refreshTex);
          }
          return existing;
        }
      }
    }

    return this.registerNewMaterialEntry(
      m,
      skinned,
      primitiveTopology,
      textures ?? this.resolveMaterialTextures(m),
      cache,
      existing,
    );
  }

  private resolveTslMaterialSetup(
    material: Material,
    skinned: boolean,
    primitiveTopology: KernelPrimitiveTopology,
  ):
    | {
        readonly plan: DirectNodeSurfacePlan;
        readonly extraParams: Float32Array;
        readonly tslTexRefs: readonly (Texture | undefined)[];
        readonly tslTexVers: readonly number[];
      }
    | undefined {
    if (
      primitiveTopology !== 'triangle-list' ||
      !this.renderer.supportsScene4Bgl ||
      !hasAuthoredSurfaceNodes(material)
    ) {
      return undefined;
    }
    const plan = prepareDirectNodeSurface(material, skinned);
    if (plan === undefined) return undefined;
    if (!this.registeredTslShaders.has(plan.shaderKey)) {
      const reg = this.renderer.registerCustomShader(plan.shaderKey, plan.wgsl, {
        skinned,
        label: plan.shaderKey,
      });
      if (!reg.ok) return undefined;
      this.registeredTslShaders.add(plan.shaderKey);
    }
    const extraParams = new Float32Array(plan.extraVec4Count * 4);
    packDirectNodeSurfaceExtraParams(material, plan, this.elapsedSeconds, extraParams);
    const tslTexRefs = readDirectNodeSurfaceTextures(plan);
    const tslTexVers = tslTexRefs.map((t) => (t !== undefined ? t.version : -1));
    return { plan, extraParams, tslTexRefs, tslTexVers };
  }

  private tslTexturesUnchanged(existing: DirectMaterialEntry): boolean {
    const plan = existing.tslPlan;
    const refs = existing.tslTexRefs;
    const vers = existing.tslTexVers;
    if (plan === undefined || refs === undefined || vers === undefined) return true;
    const next = readDirectNodeSurfaceTextures(plan);
    for (let i = 0; i < 5; i++) {
      const t = next[i];
      if (t !== refs[i] || (t !== undefined ? t.version : -1) !== vers[i]) return false;
    }
    return true;
  }

  private resolveEffectiveMaterialTextures(
    m: ThreeMaterialLike,
    fallback: MaterialTextures,
    tslSlots: readonly (Texture | undefined)[] | undefined,
  ): MaterialTextures {
    if (tslSlots === undefined) return fallback;
    const mrRef = m.roughnessMap ?? m.metalnessMap;
    return {
      mapTex: this.materialTexture(tslSlots[0] ?? m.map),
      normTex: this.materialTexture(tslSlots[1] ?? m.normalMap),
      mrTex: this.materialTexture(tslSlots[2] ?? mrRef),
      emTex: this.materialTexture(tslSlots[3] ?? m.emissiveMap),
      aoTex: this.materialTexture(tslSlots[4] ?? m.aoMap),
    };
  }

  private pickPrimaryMaterialTexture(
    m: ThreeMaterialLike,
    tslSlots: readonly (Texture | undefined)[] | undefined,
  ): Texture | null | undefined {
    if (tslSlots !== undefined) {
      for (let i = 0; i < tslSlots.length; i++) {
        if (tslSlots[i] !== undefined) return tslSlots[i];
      }
    }
    return m.map ?? m.normalMap ?? m.roughnessMap ?? m.metalnessMap ?? m.emissiveMap ?? m.aoMap;
  }

  private registerNewMaterialEntry(
    m: ThreeMaterialLike,
    skinned: boolean,
    primitiveTopology: KernelPrimitiveTopology,
    textures: MaterialTextures,
    cache: WeakMap<Material, DirectMaterialEntry>,
    existing: DirectMaterialEntry | undefined,
  ): DirectMaterialEntry | undefined {
    const props = extractMaterialProps(m);
    const tsl = this.resolveTslMaterialSetup(m, skinned, primitiveTopology);
    const tslSlots = tsl?.tslTexRefs;
    const effectiveTextures = this.resolveEffectiveMaterialTextures(m, textures, tslSlots);
    const samplerKey = this.ensureSamplerKeyForTexture(
      this.pickPrimaryMaterialTexture(m, tslSlots),
    );
    const key = `three-mat-${this.nextId++}`;
    const input = this.buildMaterialInput(
      key,
      m,
      props,
      skinned,
      primitiveTopology,
      samplerKey,
      effectiveTextures,
      tsl?.plan.shaderKey,
      tsl?.extraParams,
    );
    const res = this.renderer.ensureMaterial(input);
    if (!res.ok) return existing;

    if (existing !== undefined) {
      this.renderer.removeMaterial(existing.key);
    }
    const rec = this.renderer.getMaterialRecord(key);
    const tslFields =
      tsl !== undefined
        ? {
            tslPlan: tsl.plan,
            tslExtraParams: tsl.extraParams,
            tslTexRefs: tsl.tslTexRefs,
            tslTexVers: tsl.tslTexVers,
          }
        : primitiveTopology === 'triangle-list' && hasAuthoredSurfaceNodes(m)
          ? { tslFailedRootsSnapshot: snapshotSurfaceRoots(m) }
          : {};
    const entry: DirectMaterialEntry = {
      key,
      materialId: res.value,
      ...props,
      baseColor: [...props.baseColor],
      emissive: [...props.emissive],
      uvTransform: [...props.uvTransform],
      skinned,
      queue: rec?.queue ?? (props.transparent ? 3000 : props.masked ? 2450 : 2000),
      textures,
      lastExternalTexVer: this.externalTexVersion,
      ...tslFields,
      lastCheckedEpoch: this.frameEpoch,
    };
    cache.set(m, entry);
    return entry;
  }

  private checkTslReuseState(
    existing: DirectMaterialEntry,
    material: Material,
    primitiveTopology: KernelPrimitiveTopology,
  ): 'incompatible' | 'clean' | 'dirty-params' {
    if (existing.tslPlan === undefined) {
      if (primitiveTopology === 'triangle-list' && hasAuthoredSurfaceNodes(material)) {
        if (
          existing.tslFailedRootsSnapshot !== undefined &&
          surfaceRootsMatchSnapshot(material, existing.tslFailedRootsSnapshot)
        ) {
          return 'clean';
        }
        return 'incompatible';
      }
      return 'clean';
    }
    if (
      !surfaceRootsMatchSnapshot(material, existing.tslPlan.rootsSnapshot) ||
      !this.tslTexturesUnchanged(existing)
    ) {
      return 'incompatible';
    }
    const extra = existing.tslExtraParams;
    if (
      extra !== undefined &&
      packDirectNodeSurfaceExtraParams(material, existing.tslPlan, this.elapsedSeconds, extra)
    ) {
      return 'dirty-params';
    }
    return 'clean';
  }

  private materialTexture(source: Texture | null | undefined): MaterialTexture {
    if (source == null) return undefined;
    return this.ensureTexture(source) ?? { source, version: source.version };
  }

  private resolveMaterialTextures(m: ThreeMaterialLike): MaterialTextures {
    return {
      mapTex: this.materialTexture(m.map),
      normTex: this.materialTexture(m.normalMap),
      mrTex: this.materialTexture(m.roughnessMap ?? m.metalnessMap),
      emTex: this.materialTexture(m.emissiveMap),
      aoTex: this.materialTexture(m.aoMap),
    };
  }

  private refreshMaterialScalars(
    existing: DirectMaterialEntry,
    material: Material,
    skinned: boolean,
    primitiveTopology: KernelPrimitiveTopology,
    tex: MaterialTextures,
  ): void {
    const props = extractMaterialProps(material);
    const input = this.buildMaterialInput(
      existing.key,
      material,
      props,
      skinned,
      primitiveTopology,
      undefined,
      tex,
      existing.tslPlan?.shaderKey,
      existing.tslExtraParams,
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
    existing.normalScaleY = props.normalScaleY;
    existing.occlusionStrength = props.occlusionStrength;
    existing.envMapIntensity = props.envMapIntensity;
    existing.fog = props.fog;
    existing.vertexColors = props.vertexColors;
    existing.uvTransform[0] = props.uvTransform[0];
    existing.uvTransform[1] = props.uvTransform[1];
    existing.uvTransform[2] = props.uvTransform[2];
    existing.uvTransform[3] = props.uvTransform[3];
    existing.uvTransform[4] = props.uvTransform[4];
    existing.uvTransform[5] = props.uvTransform[5];
  }

  private buildMaterialInput(
    key: string,
    material: Material,
    props: ExtractedMaterialProps,
    skinned: boolean,
    primitiveTopology: KernelPrimitiveTopology,
    samplerKey: string | undefined,
    tex: MaterialTextures,
    customShaderKey?: string,
    extraParams?: Float32Array,
  ): KernelStandardMaterialInput {
    return {
      key,
      baseColor: props.baseColor,
      emissive: props.emissive,
      roughness: props.roughness,
      metallic: props.metallic,
      normalScale: props.normalScale,
      normalScaleY: props.normalScaleY,
      occlusionStrength: props.occlusionStrength,
      envMapIntensity: props.envMapIntensity,
      alphaMode: props.transparent ? 'blend' : props.masked ? 'mask' : 'opaque',
      alphaCutoff: props.alphaCutoff,
      transparent: props.transparent,
      additive: props.additive,
      unlit: props.unlit,
      fog: props.fog,
      vertexColors: props.vertexColors,
      depthWrite: props.depthWrite,
      doubleSided: props.doubleSided,
      cullMode: props.cullMode,
      uvTransform: props.uvTransform,
      skinned,
      ...(customShaderKey === undefined ? {} : { customShaderKey }),
      ...(extraParams === undefined ? {} : { extraParams }),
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
}
