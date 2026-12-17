import { describe, expect, it } from 'vitest';
import {
  gpuTextureFormatToCode,
  isCompressedTextureFormat,
  TEXTURE_FORMAT_ASTC_4X4_UNORM,
  TEXTURE_FORMAT_ASTC_4X4_UNORM_SRGB,
  TEXTURE_FORMAT_ASTC_6X6_UNORM,
  TEXTURE_FORMAT_ASTC_6X6_UNORM_SRGB,
  TEXTURE_FORMAT_BC1_RGBA_UNORM,
  TEXTURE_FORMAT_BC1_RGBA_UNORM_SRGB,
  TEXTURE_FORMAT_BC2_RGBA_UNORM,
  TEXTURE_FORMAT_BC2_RGBA_UNORM_SRGB,
  TEXTURE_FORMAT_BC3_RGBA_UNORM,
  TEXTURE_FORMAT_BC3_RGBA_UNORM_SRGB,
  TEXTURE_FORMAT_BC4_R_UNORM,
  TEXTURE_FORMAT_BC5_RG_UNORM,
  TEXTURE_FORMAT_BC6H_RGB_UFLOAT,
  TEXTURE_FORMAT_BC7_RGBA_UNORM,
  TEXTURE_FORMAT_BC7_RGBA_UNORM_SRGB,
  TEXTURE_FORMAT_EAC_R11_UNORM,
  TEXTURE_FORMAT_EAC_RG11_UNORM,
  TEXTURE_FORMAT_ETC2_RGB8_UNORM,
  TEXTURE_FORMAT_ETC2_RGB8_UNORM_SRGB,
  TEXTURE_FORMAT_ETC2_RGBA8_UNORM,
  TEXTURE_FORMAT_ETC2_RGBA8_UNORM_SRGB,
  TEXTURE_FORMAT_RGBA8_UNORM,
  TEXTURE_FORMAT_RGBA16_FLOAT,
  textureFormatBlockLayout,
  textureFormatCodeToGPUTextureFormat,
} from '../index.js';

describe('compressed texture format codes and standard renderer upload', () => {
  const compressedCases: ReadonlyArray<readonly [number, GPUTextureFormat]> = [
    [TEXTURE_FORMAT_BC7_RGBA_UNORM, 'bc7-rgba-unorm'],
    [TEXTURE_FORMAT_BC7_RGBA_UNORM_SRGB, 'bc7-rgba-unorm-srgb'],
    [TEXTURE_FORMAT_BC1_RGBA_UNORM, 'bc1-rgba-unorm'],
    [TEXTURE_FORMAT_BC1_RGBA_UNORM_SRGB, 'bc1-rgba-unorm-srgb'],
    [TEXTURE_FORMAT_BC2_RGBA_UNORM, 'bc2-rgba-unorm'],
    [TEXTURE_FORMAT_BC2_RGBA_UNORM_SRGB, 'bc2-rgba-unorm-srgb'],
    [TEXTURE_FORMAT_BC3_RGBA_UNORM, 'bc3-rgba-unorm'],
    [TEXTURE_FORMAT_BC3_RGBA_UNORM_SRGB, 'bc3-rgba-unorm-srgb'],
    [TEXTURE_FORMAT_BC5_RG_UNORM, 'bc5-rg-unorm'],
    [TEXTURE_FORMAT_BC4_R_UNORM, 'bc4-r-unorm'],
    [TEXTURE_FORMAT_BC6H_RGB_UFLOAT, 'bc6h-rgb-ufloat'],
    [TEXTURE_FORMAT_ETC2_RGB8_UNORM, 'etc2-rgb8unorm'],
    [TEXTURE_FORMAT_ETC2_RGB8_UNORM_SRGB, 'etc2-rgb8unorm-srgb'],
    [TEXTURE_FORMAT_ETC2_RGBA8_UNORM, 'etc2-rgba8unorm'],
    [TEXTURE_FORMAT_ETC2_RGBA8_UNORM_SRGB, 'etc2-rgba8unorm-srgb'],
    [TEXTURE_FORMAT_EAC_R11_UNORM, 'eac-r11unorm'],
    [TEXTURE_FORMAT_EAC_RG11_UNORM, 'eac-rg11unorm'],
    [TEXTURE_FORMAT_ASTC_4X4_UNORM, 'astc-4x4-unorm'],
    [TEXTURE_FORMAT_ASTC_4X4_UNORM_SRGB, 'astc-4x4-unorm-srgb'],
  ];

  it('roundtrips all BC, ETC2/EAC, and ASTC 4x4 format codes and classifies compressed formats', () => {
    for (const [code, gpuFormat] of compressedCases) {
      expect(isCompressedTextureFormat(code)).toBe(true);
      expect(textureFormatCodeToGPUTextureFormat(code)).toBe(gpuFormat);
      expect(gpuTextureFormatToCode(gpuFormat)).toBe(code);
    }
    expect(isCompressedTextureFormat(TEXTURE_FORMAT_RGBA8_UNORM)).toBe(false);
    expect(isCompressedTextureFormat(TEXTURE_FORMAT_RGBA16_FLOAT)).toBe(false);
  });
});

describe('extended compressed texture format codes and block layouts', () => {
  const extendedCases: ReadonlyArray<readonly [number, GPUTextureFormat, number, number, number]> =
    [
      [TEXTURE_FORMAT_BC1_RGBA_UNORM, 'bc1-rgba-unorm', 4, 4, 8],
      [TEXTURE_FORMAT_BC1_RGBA_UNORM_SRGB, 'bc1-rgba-unorm-srgb', 4, 4, 8],
      [TEXTURE_FORMAT_BC2_RGBA_UNORM, 'bc2-rgba-unorm', 4, 4, 16],
      [TEXTURE_FORMAT_BC2_RGBA_UNORM_SRGB, 'bc2-rgba-unorm-srgb', 4, 4, 16],
      [TEXTURE_FORMAT_BC3_RGBA_UNORM, 'bc3-rgba-unorm', 4, 4, 16],
      [TEXTURE_FORMAT_BC3_RGBA_UNORM_SRGB, 'bc3-rgba-unorm-srgb', 4, 4, 16],
      [TEXTURE_FORMAT_ETC2_RGB8_UNORM, 'etc2-rgb8unorm', 4, 4, 8],
      [TEXTURE_FORMAT_ETC2_RGB8_UNORM_SRGB, 'etc2-rgb8unorm-srgb', 4, 4, 8],
      [TEXTURE_FORMAT_ASTC_6X6_UNORM, 'astc-6x6-unorm', 6, 6, 16],
      [TEXTURE_FORMAT_ASTC_6X6_UNORM_SRGB, 'astc-6x6-unorm-srgb', 6, 6, 16],
    ];

  it('roundtrips BC1/2/3, ETC2 RGB8, and ASTC 6x6 codes and reports block layouts', () => {
    for (const [code, gpuFormat, blockWidth, blockHeight, bytesPerBlock] of extendedCases) {
      expect(isCompressedTextureFormat(code)).toBe(true);
      expect(textureFormatCodeToGPUTextureFormat(code)).toBe(gpuFormat);
      expect(gpuTextureFormatToCode(gpuFormat)).toBe(code);
      expect(textureFormatBlockLayout(gpuFormat)).toEqual({
        blockWidth,
        blockHeight,
        bytesPerBlock,
      });
    }
    expect(textureFormatBlockLayout('eac-r11unorm')).toEqual({
      blockWidth: 4,
      blockHeight: 4,
      bytesPerBlock: 8,
    });
    expect(textureFormatBlockLayout('eac-rg11unorm')).toEqual({
      blockWidth: 4,
      blockHeight: 4,
      bytesPerBlock: 16,
    });
    expect(textureFormatBlockLayout('rgba8unorm')).toEqual({
      blockWidth: 1,
      blockHeight: 1,
      bytesPerBlock: 4,
    });
  });
});
