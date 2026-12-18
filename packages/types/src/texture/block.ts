/** One texel block: 1x1 for uncompressed formats, the compression block otherwise. */
export interface TextureFormatBlock {
  readonly blockWidth: number;
  readonly blockHeight: number;
  readonly bytesPerBlock: number;
}

function block(blockWidth: number, blockHeight: number, bytesPerBlock: number): TextureFormatBlock {
  return Object.freeze({ blockWidth, blockHeight, bytesPerBlock });
}

export type CompressedTextureFormat = Extract<
  GPUTextureFormat,
  `bc${string}` | `etc2-${string}` | `eac-${string}` | `astc-${string}`
>;

const TEXEL_1 = /* @__PURE__ */ block(1, 1, 1);
const TEXEL_2 = /* @__PURE__ */ block(1, 1, 2);
const TEXEL_4 = /* @__PURE__ */ block(1, 1, 4);
const TEXEL_8 = /* @__PURE__ */ block(1, 1, 8);
const TEXEL_16 = /* @__PURE__ */ block(1, 1, 16);
const BLOCK_4X4_8 = /* @__PURE__ */ block(4, 4, 8);
const BLOCK_4X4_16 = /* @__PURE__ */ block(4, 4, 16);

// One exhaustive table in diagnostic order. Unknown JS inputs retain the four-byte estimate.
const FORMAT_BLOCKS: Record<GPUTextureFormat, TextureFormatBlock> = /* @__PURE__ */ Object.assign(
  /* @__PURE__ */ Object.create(null) as Record<GPUTextureFormat, TextureFormatBlock>,
  {
    r8unorm: TEXEL_1,
    r8snorm: TEXEL_1,
    r8uint: TEXEL_1,
    r8sint: TEXEL_1,
    r16unorm: TEXEL_2,
    r16snorm: TEXEL_2,
    r16uint: TEXEL_2,
    r16sint: TEXEL_2,
    r16float: TEXEL_2,
    rg8unorm: TEXEL_2,
    rg8snorm: TEXEL_2,
    rg8uint: TEXEL_2,
    rg8sint: TEXEL_2,
    r32uint: TEXEL_4,
    r32sint: TEXEL_4,
    r32float: TEXEL_4,
    rg16unorm: TEXEL_4,
    rg16snorm: TEXEL_4,
    rg16uint: TEXEL_4,
    rg16sint: TEXEL_4,
    rg16float: TEXEL_4,
    rgba8unorm: TEXEL_4,
    'rgba8unorm-srgb': TEXEL_4,
    rgba8snorm: TEXEL_4,
    rgba8uint: TEXEL_4,
    rgba8sint: TEXEL_4,
    bgra8unorm: TEXEL_4,
    'bgra8unorm-srgb': TEXEL_4,
    rgb9e5ufloat: TEXEL_4,
    rgb10a2uint: TEXEL_4,
    rgb10a2unorm: TEXEL_4,
    rg11b10ufloat: TEXEL_4,
    rg32uint: TEXEL_8,
    rg32sint: TEXEL_8,
    rg32float: TEXEL_8,
    rgba16unorm: TEXEL_8,
    rgba16snorm: TEXEL_8,
    rgba16uint: TEXEL_8,
    rgba16sint: TEXEL_8,
    rgba16float: TEXEL_8,
    rgba32uint: TEXEL_16,
    rgba32sint: TEXEL_16,
    rgba32float: TEXEL_16,
    stencil8: TEXEL_4,
    depth16unorm: TEXEL_4,
    depth24plus: TEXEL_4,
    'depth24plus-stencil8': TEXEL_4,
    depth32float: TEXEL_4,
    'depth32float-stencil8': TEXEL_4,
    'bc1-rgba-unorm': BLOCK_4X4_8,
    'bc1-rgba-unorm-srgb': BLOCK_4X4_8,
    'bc2-rgba-unorm': BLOCK_4X4_16,
    'bc2-rgba-unorm-srgb': BLOCK_4X4_16,
    'bc3-rgba-unorm': BLOCK_4X4_16,
    'bc3-rgba-unorm-srgb': BLOCK_4X4_16,
    'bc4-r-unorm': BLOCK_4X4_8,
    'bc4-r-snorm': BLOCK_4X4_8,
    'bc5-rg-unorm': BLOCK_4X4_16,
    'bc5-rg-snorm': BLOCK_4X4_16,
    'bc6h-rgb-ufloat': BLOCK_4X4_16,
    'bc6h-rgb-float': BLOCK_4X4_16,
    'bc7-rgba-unorm': BLOCK_4X4_16,
    'bc7-rgba-unorm-srgb': BLOCK_4X4_16,
    'etc2-rgb8unorm': BLOCK_4X4_8,
    'etc2-rgb8unorm-srgb': BLOCK_4X4_8,
    'etc2-rgb8a1unorm': BLOCK_4X4_8,
    'etc2-rgb8a1unorm-srgb': BLOCK_4X4_8,
    'etc2-rgba8unorm': BLOCK_4X4_16,
    'etc2-rgba8unorm-srgb': BLOCK_4X4_16,
    'eac-r11unorm': BLOCK_4X4_8,
    'eac-r11snorm': BLOCK_4X4_8,
    'eac-rg11unorm': BLOCK_4X4_16,
    'eac-rg11snorm': BLOCK_4X4_16,
    'astc-4x4-unorm': /* @__PURE__ */ block(4, 4, 16),
    'astc-4x4-unorm-srgb': /* @__PURE__ */ block(4, 4, 16),
    'astc-5x4-unorm': /* @__PURE__ */ block(5, 4, 16),
    'astc-5x4-unorm-srgb': /* @__PURE__ */ block(5, 4, 16),
    'astc-5x5-unorm': /* @__PURE__ */ block(5, 5, 16),
    'astc-5x5-unorm-srgb': /* @__PURE__ */ block(5, 5, 16),
    'astc-6x5-unorm': /* @__PURE__ */ block(6, 5, 16),
    'astc-6x5-unorm-srgb': /* @__PURE__ */ block(6, 5, 16),
    'astc-6x6-unorm': /* @__PURE__ */ block(6, 6, 16),
    'astc-6x6-unorm-srgb': /* @__PURE__ */ block(6, 6, 16),
    'astc-8x5-unorm': /* @__PURE__ */ block(8, 5, 16),
    'astc-8x5-unorm-srgb': /* @__PURE__ */ block(8, 5, 16),
    'astc-8x6-unorm': /* @__PURE__ */ block(8, 6, 16),
    'astc-8x6-unorm-srgb': /* @__PURE__ */ block(8, 6, 16),
    'astc-8x8-unorm': /* @__PURE__ */ block(8, 8, 16),
    'astc-8x8-unorm-srgb': /* @__PURE__ */ block(8, 8, 16),
    'astc-10x5-unorm': /* @__PURE__ */ block(10, 5, 16),
    'astc-10x5-unorm-srgb': /* @__PURE__ */ block(10, 5, 16),
    'astc-10x6-unorm': /* @__PURE__ */ block(10, 6, 16),
    'astc-10x6-unorm-srgb': /* @__PURE__ */ block(10, 6, 16),
    'astc-10x8-unorm': /* @__PURE__ */ block(10, 8, 16),
    'astc-10x8-unorm-srgb': /* @__PURE__ */ block(10, 8, 16),
    'astc-10x10-unorm': /* @__PURE__ */ block(10, 10, 16),
    'astc-10x10-unorm-srgb': /* @__PURE__ */ block(10, 10, 16),
    'astc-12x10-unorm': /* @__PURE__ */ block(12, 10, 16),
    'astc-12x10-unorm-srgb': /* @__PURE__ */ block(12, 10, 16),
    'astc-12x12-unorm': /* @__PURE__ */ block(12, 12, 16),
    'astc-12x12-unorm-srgb': /* @__PURE__ */ block(12, 12, 16),
  } satisfies Record<GPUTextureFormat, TextureFormatBlock>,
);
const FORMAT_NAMES = /* @__PURE__ */ Object.keys(FORMAT_BLOCKS) as GPUTextureFormat[];

/** WebGPU descriptor vocabulary in diagnostic order. */
export function textureFormatNames(): readonly GPUTextureFormat[] {
  return FORMAT_NAMES.slice();
}

/** True iff `format` is a WebGPU block-compressed format. */
export function isCompressedFormat(format: GPUTextureFormat): format is CompressedTextureFormat {
  return (FORMAT_BLOCKS[format]?.blockWidth ?? 1) > 1;
}

/** Texel block footprint and byte size of one `format` block. */
export function textureFormatBlock(format: GPUTextureFormat): TextureFormatBlock {
  return FORMAT_BLOCKS[format] ?? TEXEL_4;
}

/** Optional device feature required by a supported block-compressed format. */
export function textureCompressionFeature(
  format: GPUTextureFormat,
): 'texture-compression-bc' | 'texture-compression-etc2' | 'texture-compression-astc' | undefined {
  if (!isCompressedFormat(format)) return undefined;
  if (format.startsWith('bc')) return 'texture-compression-bc';
  if (format.startsWith('astc-')) return 'texture-compression-astc';
  return 'texture-compression-etc2';
}
