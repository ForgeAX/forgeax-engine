import { rhi as nullRhi } from '@forgeax/engine-rhi-null';
import { describe, expect, it } from 'vitest';
import {
  createRenderKernel,
  gpuTextureFormatToCode,
  isCompressedTextureFormat,
  KernelStandardSceneRenderer,
  TEXTURE_FORMAT_ASTC_4X4_UNORM,
  TEXTURE_FORMAT_ASTC_4X4_UNORM_SRGB,
  TEXTURE_FORMAT_BC4_R_UNORM,
  TEXTURE_FORMAT_BC5_RG_UNORM,
  TEXTURE_FORMAT_BC6H_RGB_UFLOAT,
  TEXTURE_FORMAT_BC7_RGBA_UNORM,
  TEXTURE_FORMAT_BC7_RGBA_UNORM_SRGB,
  TEXTURE_FORMAT_EAC_R11_UNORM,
  TEXTURE_FORMAT_EAC_RG11_UNORM,
  TEXTURE_FORMAT_ETC2_RGBA8_UNORM,
  TEXTURE_FORMAT_ETC2_RGBA8_UNORM_SRGB,
  TEXTURE_FORMAT_RGBA8_UNORM,
  TEXTURE_FORMAT_RGBA16_FLOAT,
  textureFormatCodeToGPUTextureFormat,
} from '../index.js';

describe('compressed texture format codes and standard renderer upload', () => {
  const compressedCases: ReadonlyArray<readonly [number, GPUTextureFormat]> = [
    [TEXTURE_FORMAT_BC7_RGBA_UNORM, 'bc7-rgba-unorm'],
    [TEXTURE_FORMAT_BC7_RGBA_UNORM_SRGB, 'bc7-rgba-unorm-srgb'],
    [TEXTURE_FORMAT_BC5_RG_UNORM, 'bc5-rg-unorm'],
    [TEXTURE_FORMAT_BC4_R_UNORM, 'bc4-r-unorm'],
    [TEXTURE_FORMAT_BC6H_RGB_UFLOAT, 'bc6h-rgb-ufloat'],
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

  it('uploads block-compressed mip chains through ensureTexture without setting RENDER_ATTACHMENT usage', async () => {
    const adapter = (await nullRhi.requestAdapter()).unwrap();
    const device = (await adapter.requestDevice()).unwrap();
    const kernelRes = await createRenderKernel({
      device,
      createShaderModuleImmediate: (_dev, desc) =>
        ({
          ok: true,
          value: { label: desc.label, destroy() {} },
        }) as never,
    });
    expect(kernelRes.ok).toBe(true);
    if (!kernelRes.ok) return;
    const kernel = kernelRes.value;
    const createdDescs: Array<{ format?: number; mipLevelCount?: number; usage?: number }> = [];
    const origCreate = kernel.assets.createTexture.bind(kernel.assets);
    kernel.assets.createTexture = (desc, data) => {
      createdDescs.push({
        format: desc.format,
        mipLevelCount: desc.mipLevelCount,
        usage: desc.usage,
      });
      return origCreate(desc, data);
    };

    const rendererRes = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    });
    expect(rendererRes.ok).toBe(true);
    if (!rendererRes.ok) return;
    const renderer = rendererRes.value;
    try {
      const payload = new Uint8Array(64 + 16);
      const texRes = renderer.ensureTexture({
        key: 'compressed-bc7-mip',
        width: 8,
        height: 8,
        data: payload,
        format: 'bc7-rgba-unorm-srgb',
        mipLevelCount: 2,
        generateMips: true,
        label: 'test.bc7',
      });
      expect(texRes.ok).toBe(true);
      const last = createdDescs.at(-1);
      expect(last?.format).toBe(TEXTURE_FORMAT_BC7_RGBA_UNORM_SRGB);
      expect(last?.mipLevelCount).toBe(2);
      // RENDER_ATTACHMENT (0x10) must never be set on compressed formats.
      expect((last?.usage ?? 0) & 0x10).toBe(0);
    } finally {
      renderer.dispose();
      kernel.dispose();
    }
  });
});
