// Dual-mode DynamicTexture upload source contract:
// - Browser: HTMLCanvasElement | OffscreenCanvas | ImageBitmap | VideoFrame | Uint8Array
// - Node/native: Uint8Array pixel payload (RGBA8/format-matched)

export type BrowserDynamicImageSource =
  | HTMLCanvasElement
  | OffscreenCanvas
  | ImageBitmap
  | VideoFrame;

export type DynamicTextureUploadSource = Uint8Array | BrowserDynamicImageSource;

export function isByteDynamicSource(source: DynamicTextureUploadSource): source is Uint8Array {
  return source instanceof Uint8Array;
}

export interface DynamicTextureDesc {
  readonly width: number;
  readonly height: number;
  readonly format: TextureFormatCode;
  readonly mipmapped?: boolean;
  readonly label?: string;
}

export interface DynamicTextureStats {
  readonly width: number;
  readonly height: number;
  readonly revision: number;
  readonly viewGeneration: number;
  readonly inPlaceUpdates: number;
  readonly reallocations: number;
}

export const TEXTURE_FORMAT_RGBA8_UNORM = 1;
export const TEXTURE_FORMAT_RGBA8_UNORM_SRGB = 2;
export const TEXTURE_FORMAT_BGRA8_UNORM = 3;
export const TEXTURE_FORMAT_BGRA8_UNORM_SRGB = 4;
export const TEXTURE_FORMAT_RGBA16_FLOAT = 5;
export const TEXTURE_FORMAT_DEPTH32_FLOAT = 6;
export const TEXTURE_FORMAT_RG11B10_UFLOAT = 7;
export const TEXTURE_FORMAT_R8_UNORM = 8;
export const TEXTURE_FORMAT_RG8_UNORM = 9;
export const TEXTURE_FORMAT_R16_FLOAT = 10;
export const TEXTURE_FORMAT_RG16_FLOAT = 11;
export const TEXTURE_FORMAT_R32_FLOAT = 12;
export const TEXTURE_FORMAT_RGBA32_FLOAT = 13;
export const TEXTURE_FORMAT_DEPTH24_PLUS = 14;
export const TEXTURE_FORMAT_DEPTH24_PLUS_STENCIL8 = 15;
export const TEXTURE_FORMAT_RGB10A2_UNORM = 16;
export const TEXTURE_FORMAT_RG32_FLOAT = 17;
export const TEXTURE_FORMAT_BC7_RGBA_UNORM = 18;
export const TEXTURE_FORMAT_BC7_RGBA_UNORM_SRGB = 19;
export const TEXTURE_FORMAT_BC5_RG_UNORM = 20;
export const TEXTURE_FORMAT_BC4_R_UNORM = 21;
export const TEXTURE_FORMAT_BC6H_RGB_UFLOAT = 22;
export const TEXTURE_FORMAT_ETC2_RGBA8_UNORM = 23;
export const TEXTURE_FORMAT_ETC2_RGBA8_UNORM_SRGB = 24;
export const TEXTURE_FORMAT_EAC_R11_UNORM = 25;
export const TEXTURE_FORMAT_EAC_RG11_UNORM = 26;
export const TEXTURE_FORMAT_ASTC_4X4_UNORM = 27;
export const TEXTURE_FORMAT_ASTC_4X4_UNORM_SRGB = 28;
export const TEXTURE_FORMAT_BC1_RGBA_UNORM = 29;
export const TEXTURE_FORMAT_BC1_RGBA_UNORM_SRGB = 30;
export const TEXTURE_FORMAT_BC2_RGBA_UNORM = 31;
export const TEXTURE_FORMAT_BC2_RGBA_UNORM_SRGB = 32;
export const TEXTURE_FORMAT_BC3_RGBA_UNORM = 33;
export const TEXTURE_FORMAT_BC3_RGBA_UNORM_SRGB = 34;
export const TEXTURE_FORMAT_ETC2_RGB8_UNORM = 35;
export const TEXTURE_FORMAT_ETC2_RGB8_UNORM_SRGB = 36;
export const TEXTURE_FORMAT_ASTC_6X6_UNORM = 37;
export const TEXTURE_FORMAT_ASTC_6X6_UNORM_SRGB = 38;
export const TEXTURE_FORMAT_DEPTH32_FLOAT_STENCIL8 = 39;
export const TEXTURE_FORMAT_R32_UINT = 40;
export const TEXTURE_FORMAT_RG32_UINT = 41;
export const TEXTURE_FORMAT_RGBA32_UINT = 42;

export type TextureFormatCode =
  | typeof TEXTURE_FORMAT_RGBA8_UNORM
  | typeof TEXTURE_FORMAT_RGBA8_UNORM_SRGB
  | typeof TEXTURE_FORMAT_BGRA8_UNORM
  | typeof TEXTURE_FORMAT_BGRA8_UNORM_SRGB
  | typeof TEXTURE_FORMAT_RGBA16_FLOAT
  | typeof TEXTURE_FORMAT_DEPTH32_FLOAT
  | typeof TEXTURE_FORMAT_RG11B10_UFLOAT
  | typeof TEXTURE_FORMAT_R8_UNORM
  | typeof TEXTURE_FORMAT_RG8_UNORM
  | typeof TEXTURE_FORMAT_R16_FLOAT
  | typeof TEXTURE_FORMAT_RG16_FLOAT
  | typeof TEXTURE_FORMAT_R32_FLOAT
  | typeof TEXTURE_FORMAT_RGBA32_FLOAT
  | typeof TEXTURE_FORMAT_DEPTH24_PLUS
  | typeof TEXTURE_FORMAT_DEPTH24_PLUS_STENCIL8
  | typeof TEXTURE_FORMAT_RGB10A2_UNORM
  | typeof TEXTURE_FORMAT_RG32_FLOAT
  | typeof TEXTURE_FORMAT_BC7_RGBA_UNORM
  | typeof TEXTURE_FORMAT_BC7_RGBA_UNORM_SRGB
  | typeof TEXTURE_FORMAT_BC5_RG_UNORM
  | typeof TEXTURE_FORMAT_BC4_R_UNORM
  | typeof TEXTURE_FORMAT_BC6H_RGB_UFLOAT
  | typeof TEXTURE_FORMAT_ETC2_RGBA8_UNORM
  | typeof TEXTURE_FORMAT_ETC2_RGBA8_UNORM_SRGB
  | typeof TEXTURE_FORMAT_EAC_R11_UNORM
  | typeof TEXTURE_FORMAT_EAC_RG11_UNORM
  | typeof TEXTURE_FORMAT_ASTC_4X4_UNORM
  | typeof TEXTURE_FORMAT_ASTC_4X4_UNORM_SRGB
  | typeof TEXTURE_FORMAT_BC1_RGBA_UNORM
  | typeof TEXTURE_FORMAT_BC1_RGBA_UNORM_SRGB
  | typeof TEXTURE_FORMAT_BC2_RGBA_UNORM
  | typeof TEXTURE_FORMAT_BC2_RGBA_UNORM_SRGB
  | typeof TEXTURE_FORMAT_BC3_RGBA_UNORM
  | typeof TEXTURE_FORMAT_BC3_RGBA_UNORM_SRGB
  | typeof TEXTURE_FORMAT_ETC2_RGB8_UNORM
  | typeof TEXTURE_FORMAT_ETC2_RGB8_UNORM_SRGB
  | typeof TEXTURE_FORMAT_ASTC_6X6_UNORM
  | typeof TEXTURE_FORMAT_ASTC_6X6_UNORM_SRGB
  | typeof TEXTURE_FORMAT_DEPTH32_FLOAT_STENCIL8
  | typeof TEXTURE_FORMAT_R32_UINT
  | typeof TEXTURE_FORMAT_RG32_UINT
  | typeof TEXTURE_FORMAT_RGBA32_UINT;

const CODE_TO_GPU_FORMAT: Readonly<Record<number, GPUTextureFormat>> = {
  [TEXTURE_FORMAT_RGBA8_UNORM]: 'rgba8unorm',
  [TEXTURE_FORMAT_RGBA8_UNORM_SRGB]: 'rgba8unorm-srgb',
  [TEXTURE_FORMAT_BGRA8_UNORM]: 'bgra8unorm',
  [TEXTURE_FORMAT_BGRA8_UNORM_SRGB]: 'bgra8unorm-srgb',
  [TEXTURE_FORMAT_RGBA16_FLOAT]: 'rgba16float',
  [TEXTURE_FORMAT_DEPTH32_FLOAT]: 'depth32float',
  [TEXTURE_FORMAT_RG11B10_UFLOAT]: 'rg11b10ufloat',
  [TEXTURE_FORMAT_R8_UNORM]: 'r8unorm',
  [TEXTURE_FORMAT_RG8_UNORM]: 'rg8unorm',
  [TEXTURE_FORMAT_R16_FLOAT]: 'r16float',
  [TEXTURE_FORMAT_RG16_FLOAT]: 'rg16float',
  [TEXTURE_FORMAT_R32_FLOAT]: 'r32float',
  [TEXTURE_FORMAT_RGBA32_FLOAT]: 'rgba32float',
  [TEXTURE_FORMAT_DEPTH24_PLUS]: 'depth24plus',
  [TEXTURE_FORMAT_DEPTH24_PLUS_STENCIL8]: 'depth24plus-stencil8',
  [TEXTURE_FORMAT_RGB10A2_UNORM]: 'rgb10a2unorm',
  [TEXTURE_FORMAT_RG32_FLOAT]: 'rg32float',
  [TEXTURE_FORMAT_BC7_RGBA_UNORM]: 'bc7-rgba-unorm',
  [TEXTURE_FORMAT_BC7_RGBA_UNORM_SRGB]: 'bc7-rgba-unorm-srgb',
  [TEXTURE_FORMAT_BC5_RG_UNORM]: 'bc5-rg-unorm',
  [TEXTURE_FORMAT_BC4_R_UNORM]: 'bc4-r-unorm',
  [TEXTURE_FORMAT_BC6H_RGB_UFLOAT]: 'bc6h-rgb-ufloat',
  [TEXTURE_FORMAT_ETC2_RGBA8_UNORM]: 'etc2-rgba8unorm',
  [TEXTURE_FORMAT_ETC2_RGBA8_UNORM_SRGB]: 'etc2-rgba8unorm-srgb',
  [TEXTURE_FORMAT_EAC_R11_UNORM]: 'eac-r11unorm',
  [TEXTURE_FORMAT_EAC_RG11_UNORM]: 'eac-rg11unorm',
  [TEXTURE_FORMAT_ASTC_4X4_UNORM]: 'astc-4x4-unorm',
  [TEXTURE_FORMAT_ASTC_4X4_UNORM_SRGB]: 'astc-4x4-unorm-srgb',
  [TEXTURE_FORMAT_BC1_RGBA_UNORM]: 'bc1-rgba-unorm',
  [TEXTURE_FORMAT_BC1_RGBA_UNORM_SRGB]: 'bc1-rgba-unorm-srgb',
  [TEXTURE_FORMAT_BC2_RGBA_UNORM]: 'bc2-rgba-unorm',
  [TEXTURE_FORMAT_BC2_RGBA_UNORM_SRGB]: 'bc2-rgba-unorm-srgb',
  [TEXTURE_FORMAT_BC3_RGBA_UNORM]: 'bc3-rgba-unorm',
  [TEXTURE_FORMAT_BC3_RGBA_UNORM_SRGB]: 'bc3-rgba-unorm-srgb',
  [TEXTURE_FORMAT_ETC2_RGB8_UNORM]: 'etc2-rgb8unorm',
  [TEXTURE_FORMAT_ETC2_RGB8_UNORM_SRGB]: 'etc2-rgb8unorm-srgb',
  [TEXTURE_FORMAT_ASTC_6X6_UNORM]: 'astc-6x6-unorm',
  [TEXTURE_FORMAT_ASTC_6X6_UNORM_SRGB]: 'astc-6x6-unorm-srgb',
  [TEXTURE_FORMAT_DEPTH32_FLOAT_STENCIL8]: 'depth32float-stencil8',
  [TEXTURE_FORMAT_R32_UINT]: 'r32uint',
  [TEXTURE_FORMAT_RG32_UINT]: 'rg32uint',
  [TEXTURE_FORMAT_RGBA32_UINT]: 'rgba32uint',
};

const GPU_FORMAT_TO_CODE: Readonly<Partial<Record<GPUTextureFormat, TextureFormatCode>>> = {
  rgba8unorm: TEXTURE_FORMAT_RGBA8_UNORM,
  'rgba8unorm-srgb': TEXTURE_FORMAT_RGBA8_UNORM_SRGB,
  bgra8unorm: TEXTURE_FORMAT_BGRA8_UNORM,
  'bgra8unorm-srgb': TEXTURE_FORMAT_BGRA8_UNORM_SRGB,
  rgba16float: TEXTURE_FORMAT_RGBA16_FLOAT,
  depth32float: TEXTURE_FORMAT_DEPTH32_FLOAT,
  rg11b10ufloat: TEXTURE_FORMAT_RG11B10_UFLOAT,
  r8unorm: TEXTURE_FORMAT_R8_UNORM,
  rg8unorm: TEXTURE_FORMAT_RG8_UNORM,
  r16float: TEXTURE_FORMAT_R16_FLOAT,
  rg16float: TEXTURE_FORMAT_RG16_FLOAT,
  r32float: TEXTURE_FORMAT_R32_FLOAT,
  rgba32float: TEXTURE_FORMAT_RGBA32_FLOAT,
  depth24plus: TEXTURE_FORMAT_DEPTH24_PLUS,
  'depth24plus-stencil8': TEXTURE_FORMAT_DEPTH24_PLUS_STENCIL8,
  rgb10a2unorm: TEXTURE_FORMAT_RGB10A2_UNORM,
  rg32float: TEXTURE_FORMAT_RG32_FLOAT,
  'bc7-rgba-unorm': TEXTURE_FORMAT_BC7_RGBA_UNORM,
  'bc7-rgba-unorm-srgb': TEXTURE_FORMAT_BC7_RGBA_UNORM_SRGB,
  'bc5-rg-unorm': TEXTURE_FORMAT_BC5_RG_UNORM,
  'bc4-r-unorm': TEXTURE_FORMAT_BC4_R_UNORM,
  'bc6h-rgb-ufloat': TEXTURE_FORMAT_BC6H_RGB_UFLOAT,
  'etc2-rgba8unorm': TEXTURE_FORMAT_ETC2_RGBA8_UNORM,
  'etc2-rgba8unorm-srgb': TEXTURE_FORMAT_ETC2_RGBA8_UNORM_SRGB,
  'eac-r11unorm': TEXTURE_FORMAT_EAC_R11_UNORM,
  'eac-rg11unorm': TEXTURE_FORMAT_EAC_RG11_UNORM,
  'astc-4x4-unorm': TEXTURE_FORMAT_ASTC_4X4_UNORM,
  'astc-4x4-unorm-srgb': TEXTURE_FORMAT_ASTC_4X4_UNORM_SRGB,
  'bc1-rgba-unorm': TEXTURE_FORMAT_BC1_RGBA_UNORM,
  'bc1-rgba-unorm-srgb': TEXTURE_FORMAT_BC1_RGBA_UNORM_SRGB,
  'bc2-rgba-unorm': TEXTURE_FORMAT_BC2_RGBA_UNORM,
  'bc2-rgba-unorm-srgb': TEXTURE_FORMAT_BC2_RGBA_UNORM_SRGB,
  'bc3-rgba-unorm': TEXTURE_FORMAT_BC3_RGBA_UNORM,
  'bc3-rgba-unorm-srgb': TEXTURE_FORMAT_BC3_RGBA_UNORM_SRGB,
  'etc2-rgb8unorm': TEXTURE_FORMAT_ETC2_RGB8_UNORM,
  'etc2-rgb8unorm-srgb': TEXTURE_FORMAT_ETC2_RGB8_UNORM_SRGB,
  'astc-6x6-unorm': TEXTURE_FORMAT_ASTC_6X6_UNORM,
  'astc-6x6-unorm-srgb': TEXTURE_FORMAT_ASTC_6X6_UNORM_SRGB,
  'depth32float-stencil8': TEXTURE_FORMAT_DEPTH32_FLOAT_STENCIL8,
  r32uint: TEXTURE_FORMAT_R32_UINT,
  rg32uint: TEXTURE_FORMAT_RG32_UINT,
  rgba32uint: TEXTURE_FORMAT_RGBA32_UINT,
};

export interface TextureFormatBlockLayout {
  readonly blockWidth: number;
  readonly blockHeight: number;
  readonly bytesPerBlock: number;
}

const COMPRESSED_BLOCK_LAYOUTS: Readonly<
  Partial<Record<GPUTextureFormat, TextureFormatBlockLayout>>
> = {
  'bc1-rgba-unorm': { blockWidth: 4, blockHeight: 4, bytesPerBlock: 8 },
  'bc1-rgba-unorm-srgb': { blockWidth: 4, blockHeight: 4, bytesPerBlock: 8 },
  'bc2-rgba-unorm': { blockWidth: 4, blockHeight: 4, bytesPerBlock: 16 },
  'bc2-rgba-unorm-srgb': { blockWidth: 4, blockHeight: 4, bytesPerBlock: 16 },
  'bc3-rgba-unorm': { blockWidth: 4, blockHeight: 4, bytesPerBlock: 16 },
  'bc3-rgba-unorm-srgb': { blockWidth: 4, blockHeight: 4, bytesPerBlock: 16 },
  'bc4-r-unorm': { blockWidth: 4, blockHeight: 4, bytesPerBlock: 8 },
  'bc5-rg-unorm': { blockWidth: 4, blockHeight: 4, bytesPerBlock: 16 },
  'bc6h-rgb-ufloat': { blockWidth: 4, blockHeight: 4, bytesPerBlock: 16 },
  'bc7-rgba-unorm': { blockWidth: 4, blockHeight: 4, bytesPerBlock: 16 },
  'bc7-rgba-unorm-srgb': { blockWidth: 4, blockHeight: 4, bytesPerBlock: 16 },
  'etc2-rgb8unorm': { blockWidth: 4, blockHeight: 4, bytesPerBlock: 8 },
  'etc2-rgb8unorm-srgb': { blockWidth: 4, blockHeight: 4, bytesPerBlock: 8 },
  'etc2-rgba8unorm': { blockWidth: 4, blockHeight: 4, bytesPerBlock: 16 },
  'etc2-rgba8unorm-srgb': { blockWidth: 4, blockHeight: 4, bytesPerBlock: 16 },
  'eac-r11unorm': { blockWidth: 4, blockHeight: 4, bytesPerBlock: 8 },
  'eac-rg11unorm': { blockWidth: 4, blockHeight: 4, bytesPerBlock: 16 },
  'astc-4x4-unorm': { blockWidth: 4, blockHeight: 4, bytesPerBlock: 16 },
  'astc-4x4-unorm-srgb': { blockWidth: 4, blockHeight: 4, bytesPerBlock: 16 },
  'astc-6x6-unorm': { blockWidth: 6, blockHeight: 6, bytesPerBlock: 16 },
  'astc-6x6-unorm-srgb': { blockWidth: 6, blockHeight: 6, bytesPerBlock: 16 },
};

const FORMAT_BYTES_PER_PIXEL: Readonly<Partial<Record<GPUTextureFormat, number>>> = {
  r8unorm: 1,
  rg8unorm: 2,
  r16float: 2,
  rgba8unorm: 4,
  'rgba8unorm-srgb': 4,
  bgra8unorm: 4,
  'bgra8unorm-srgb': 4,
  rg11b10ufloat: 4,
  rgb10a2unorm: 4,
  rg16float: 4,
  r32float: 4,
  r32uint: 4,
  rg32uint: 8,
  rgba32uint: 16,
  depth32float: 4,
  depth24plus: 4,
  'depth24plus-stencil8': 4,
  'depth32float-stencil8': 8,
  rgba16float: 8,
  rg32float: 8,
  rgba32float: 16,
};

export function textureFormatCodeToGPUTextureFormat(code: number): GPUTextureFormat {
  return CODE_TO_GPU_FORMAT[code] ?? 'rgba8unorm';
}

export function gpuTextureFormatToCode(format: GPUTextureFormat): TextureFormatCode {
  return GPU_FORMAT_TO_CODE[format] ?? TEXTURE_FORMAT_RGBA8_UNORM;
}

export function textureFormatBytesPerPixel(format: GPUTextureFormat): number {
  return FORMAT_BYTES_PER_PIXEL[format] ?? 4;
}

export function textureFormatBlockLayout(format: GPUTextureFormat): TextureFormatBlockLayout {
  const compressed = COMPRESSED_BLOCK_LAYOUTS[format];
  if (compressed !== undefined) return compressed;
  return {
    blockWidth: 1,
    blockHeight: 1,
    bytesPerBlock: textureFormatBytesPerPixel(format),
  };
}

export function isCompressedTextureFormat(code: number): boolean {
  return code >= TEXTURE_FORMAT_BC7_RGBA_UNORM && code <= TEXTURE_FORMAT_ASTC_6X6_UNORM_SRGB;
}

export function isDepthTextureFormat(format: GPUTextureFormat): boolean {
  return (
    format === 'depth32float' ||
    format === 'depth24plus' ||
    format === 'depth24plus-stencil8' ||
    format === 'depth16unorm' ||
    format === 'depth32float-stencil8'
  );
}
