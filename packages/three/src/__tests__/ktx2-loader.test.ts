import {
  getNativeBasisTranscoder,
  hasNativeBasisTranscoder,
  registerNativeBasisTranscoder,
} from '@forgeax/engine-codec';
import {
  NoColorSpace,
  RGBA_ASTC_4x4_Format,
  RGBA_ASTC_6x6_Format,
  RGBA_BPTC_Format,
  RGBA_ETC2_EAC_Format,
  SRGBColorSpace,
} from 'three/src/Three.Core.js';
import { afterEach, describe, expect, it } from 'vitest';
import { KTX2Loader } from '../addons/loaders/KTX2Loader';

/** Minimal valid Basis Universal KTX2 header + DFD (UASTC LDR sRGB, 16x16, 1 mip). */
function makeMinimalBasisKtx2Bytes(width = 16, height = 16): Uint8Array<ArrayBuffer> {
  const dfdOffset = 80 + 24; // header(80) + 1 levelIndex(24)
  const dfdTotalSize = 4 + 24 + 16; // totalSize + basic block + 1 sample = 44
  const buf = new ArrayBuffer(dfdOffset + dfdTotalSize + 16);
  const u8 = new Uint8Array(buf);
  const dv = new DataView(buf);
  // KTX2 identifier
  u8.set([0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  dv.setUint32(12, 0, true); // vkFormat = VK_FORMAT_UNDEFINED (Basis)
  dv.setUint32(16, 1, true); // typeSize
  dv.setUint32(20, width, true);
  dv.setUint32(24, height, true);
  dv.setUint32(28, 0, true); // pixelDepth
  dv.setUint32(32, 0, true); // layerCount
  dv.setUint32(36, 1, true); // faceCount
  dv.setUint32(40, 1, true); // levelCount
  dv.setUint32(44, 0, true); // supercompressionScheme
  dv.setUint32(48, dfdOffset, true);
  dv.setUint32(52, dfdTotalSize, true);
  // level 0 index
  dv.setBigUint64(80, BigInt(dfdOffset + dfdTotalSize), true);
  dv.setBigUint64(88, 16n, true);
  dv.setBigUint64(96, 16n, true);
  // DFD
  dv.setUint32(dfdOffset, dfdTotalSize, true);
  // descriptor header: vendorId=0, descriptorType=0, version=2, blockSize=40
  dv.setUint32(dfdOffset + 4, 0, true);
  dv.setUint16(dfdOffset + 8, 2, true);
  dv.setUint16(dfdOffset + 10, 40, true);
  u8[dfdOffset + 12] = 166; // colorModel = KHR_DF_MODEL_UASTC
  u8[dfdOffset + 13] = 1; // colorPrimaries = BT709
  u8[dfdOffset + 14] = 2; // transferFunction = SRGB
  u8[dfdOffset + 15] = 0;
  // sample 0 (RGBA)
  u8[dfdOffset + 31] = 0; // channelType = 0 (RGBA)
  return u8;
}

describe('KTX2Loader Three.js plugin compatibility', () => {
  const prevNative = getNativeBasisTranscoder();
  afterEach(() => {
    registerNativeBasisTranscoder(prevNative);
  });

  it('detects WebGPU and WebGL compression capabilities and preserves Three.js workerPool surface', () => {
    const loader = new KTX2Loader();
    loader.setTranscoderPath('/basis/').setWorkerLimit(6);
    expect(loader.transcoderPath).toBe('/basis/');
    expect(loader.workerLimit).toBe(6);
    expect(Array.isArray(loader.workerPool.workers)).toBe(true);

    loader.detectSupport({
      hasFeature: (f) => f === 'texture-compression-bc' || f === 'texture-compression-astc',
    });
    expect(loader.workerConfig?.bptcSupported).toBe(true);
    expect(loader.workerConfig?.astcSupported).toBe(true);
    expect(loader.workerConfig?.etc2Supported).toBe(false);

    loader.detectSupport({
      extensions: { has: (ext) => ext === 'WEBGL_compressed_texture_etc' },
    });
    expect(loader.workerConfig?.bptcSupported).toBe(false);
    expect(loader.workerConfig?.etc2Supported).toBe(true);
    loader.dispose();
  });

  it('routes Basis KTX2 transcoding through @forgeax/engine-codec native hook with BC > ASTC > ETC2 priority', async () => {
    const requestedFormats: GPUTextureFormat[] = [];
    registerNativeBasisTranscoder({
      async transcodeKtx2Async(_bytes, targetFormat) {
        requestedFormats.push(targetFormat);
        const data = new Uint8Array(256 + 64);
        data.fill(0xab);
        return {
          format: targetFormat,
          width: 16,
          height: 16,
          isSrgb: targetFormat.endsWith('-srgb'),
          hasAlpha: true,
          levels: [
            { width: 16, height: 16, byteLength: 256 },
            { width: 8, height: 8, byteLength: 64 },
          ],
          data,
        };
      },
    });
    expect(hasNativeBasisTranscoder()).toBe(true);

    const ktx2 = makeMinimalBasisKtx2Bytes(16, 16);
    const ab = ktx2.buffer.slice(ktx2.byteOffset, ktx2.byteOffset + ktx2.byteLength);

    // 1. Desktop (BC + ASTC) -> selects BC7 sRGB
    const desktopLoader = new KTX2Loader().detectSupport({
      hasFeature: (f) => f === 'texture-compression-bc' || f === 'texture-compression-astc',
    });
    const bcTex = await new Promise<Awaited<ReturnType<KTX2Loader['loadAsync']>>>(
      (resolve, reject) => {
        void desktopLoader.parse(ab, resolve, reject);
      },
    );
    expect(bcTex.isCompressedTexture).toBe(true);
    expect(bcTex.format).toBe(RGBA_BPTC_Format);
    expect(bcTex.colorSpace).toBe(SRGBColorSpace);
    expect(bcTex.mipmaps).toHaveLength(2);
    expect(bcTex.mipmaps[0]?.data.byteLength).toBe(256);

    // 2. Mobile (ASTC + ETC2, no BC) -> selects ASTC 4x4 sRGB
    const mobileLoader = new KTX2Loader().detectSupport({
      hasFeature: (f) => f === 'texture-compression-astc' || f === 'texture-compression-etc2',
    });
    const astcTex = await new Promise<Awaited<ReturnType<KTX2Loader['loadAsync']>>>(
      (resolve, reject) => {
        void mobileLoader.parse(ab, resolve, reject);
      },
    );
    expect(astcTex.format).toBe(RGBA_ASTC_4x4_Format);

    // 3. ETC2-only -> selects ETC2 RGBA8 sRGB
    const etcLoader = new KTX2Loader().detectSupport({
      hasFeature: (f) => f === 'texture-compression-etc2',
    });
    const etcTex = await new Promise<Awaited<ReturnType<KTX2Loader['loadAsync']>>>(
      (resolve, reject) => {
        void etcLoader.parse(ab, resolve, reject);
      },
    );
    expect(etcTex.format).toBe(RGBA_ETC2_EAC_Format);

    expect(requestedFormats).toEqual([
      'bc7-rgba-unorm-srgb',
      'astc-4x4-unorm-srgb',
      'etc2-rgba8unorm-srgb',
    ]);
  });

  it('rejects precompressed BC7 KTX2 textures on mobile GPUs without BC support', async () => {
    const ktx2 = makeMinimalBasisKtx2Bytes(4, 4);
    const dv = new DataView(ktx2.buffer, ktx2.byteOffset, ktx2.byteLength);
    // VK_FORMAT_BC7_UNORM_BLOCK = 145
    dv.setUint32(12, 145, true);
    const ab = ktx2.buffer.slice(ktx2.byteOffset, ktx2.byteOffset + ktx2.byteLength);

    const mobileLoader = new KTX2Loader().detectSupport({
      hasFeature: (f) => f === 'texture-compression-astc' || f === 'texture-compression-etc2',
    });
    await expect(
      new Promise((resolve, reject) => {
        void mobileLoader.parse(ab, resolve, reject);
      }),
    ).rejects.toThrow(/does not support precompressed format bc7-rgba-unorm/);

    const desktopLoader = new KTX2Loader().detectSupport({
      hasFeature: (f) => f === 'texture-compression-bc',
    });
    const tex = await new Promise<Awaited<ReturnType<KTX2Loader['loadAsync']>>>(
      (resolve, reject) => {
        void desktopLoader.parse(ab, resolve, reject);
      },
    );
    expect(tex.isCompressedTexture).toBe(true);
    expect(tex.format).toBe(RGBA_BPTC_Format);
  });

  it('loads precompressed ASTC 6x6 unorm (vkFormat 165) and sRGB (vkFormat 166) KTX2 textures', async () => {
    const buildAstc6x6Ktx2 = (vkFormat: number): ArrayBuffer => {
      // 16x16 -> 3x3 blocks * 16 = 144 bytes; 8x8 -> 2x2 * 16 = 64 bytes.
      const lvl0 = new Uint8Array(144).fill(0x5a);
      const lvl1 = new Uint8Array(64).fill(0x3c);
      const dataOff = 80 + 2 * 24;
      const buf = new ArrayBuffer(dataOff + lvl0.byteLength + lvl1.byteLength);
      const u8 = new Uint8Array(buf);
      const dv = new DataView(buf);
      u8.set([0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a], 0);
      dv.setUint32(12, vkFormat, true);
      dv.setUint32(16, 1, true);
      dv.setUint32(20, 16, true);
      dv.setUint32(24, 16, true);
      dv.setUint32(36, 1, true);
      dv.setUint32(40, 2, true);
      dv.setBigUint64(80, BigInt(dataOff), true);
      dv.setBigUint64(88, BigInt(lvl0.byteLength), true);
      dv.setBigUint64(96, BigInt(lvl0.byteLength), true);
      dv.setBigUint64(104, BigInt(dataOff + lvl0.byteLength), true);
      dv.setBigUint64(112, BigInt(lvl1.byteLength), true);
      dv.setBigUint64(120, BigInt(lvl1.byteLength), true);
      u8.set(lvl0, dataOff);
      u8.set(lvl1, dataOff + lvl0.byteLength);
      return buf;
    };

    const astcLoader = new KTX2Loader().detectSupport({
      hasFeature: (f) => f === 'texture-compression-astc',
    });
    const srgbTex = await new Promise<Awaited<ReturnType<KTX2Loader['loadAsync']>>>(
      (resolve, reject) => {
        void astcLoader.parse(buildAstc6x6Ktx2(166), resolve, reject);
      },
    );
    expect(srgbTex.isCompressedTexture).toBe(true);
    expect(srgbTex.format).toBe(RGBA_ASTC_6x6_Format);
    expect(srgbTex.colorSpace).toBe(SRGBColorSpace);
    expect(srgbTex.mipmaps).toHaveLength(2);
    expect(srgbTex.mipmaps[0]?.data.byteLength).toBe(144);
    expect(srgbTex.mipmaps[1]?.data.byteLength).toBe(64);

    const unormTex = await new Promise<Awaited<ReturnType<KTX2Loader['loadAsync']>>>(
      (resolve, reject) => {
        void astcLoader.parse(buildAstc6x6Ktx2(165), resolve, reject);
      },
    );
    expect(unormTex.isCompressedTexture).toBe(true);
    expect(unormTex.format).toBe(RGBA_ASTC_6x6_Format);
    expect(unormTex.colorSpace).toBe(NoColorSpace);

    const bcOnlyLoader = new KTX2Loader().detectSupport({
      hasFeature: (f) => f === 'texture-compression-bc',
    });
    await expect(
      new Promise((resolve, reject) => {
        void bcOnlyLoader.parse(buildAstc6x6Ktx2(166), resolve, reject);
      }),
    ).rejects.toThrow(/does not support precompressed format astc-6x6-unorm-srgb/);
  });
});
