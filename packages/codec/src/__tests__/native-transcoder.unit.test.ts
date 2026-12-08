import { afterEach, describe, expect, it } from 'vitest';
import {
  getNativeBasisTranscoder,
  hasNativeBasisTranscoder,
  type Ktx2Parsed,
  type NativeBasisTranscoderBackend,
  registerNativeBasisTranscoder,
  transcodeKtx2,
  transcodeKtx2Packed,
} from '../index.js';

function fakeParsedKtx2(rawBytes: Uint8Array): Ktx2Parsed {
  return {
    rawBytes,
    header: {
      vkFormat: 0,
      typeSize: 1,
      pixelWidth: 8,
      pixelHeight: 8,
      pixelDepth: 0,
      layerCount: 0,
      faceCount: 1,
      levelCount: 2,
      supercompressionScheme: 0,
    },
    index: {
      dfdByteOffset: 0,
      dfdByteLength: 0,
      kvdByteOffset: 0,
      kvdByteLength: 0,
      sgdByteOffset: 0,
      sgdByteLength: 0,
    },
    levelIndex: [],
    dfd: null,
    kvEntries: [],
    sgd: null,
  };
}

describe('native Basis KTX2 transcoder hook', () => {
  afterEach(() => {
    registerNativeBasisTranscoder(undefined);
  });

  it('registers, queries, and unregisters the native transcoder backend', () => {
    expect(getNativeBasisTranscoder()).toBeUndefined();
    expect(hasNativeBasisTranscoder()).toBe(false);
    const backend: NativeBasisTranscoderBackend = {
      async transcodeKtx2Async(_bytes, format) {
        return {
          width: 4,
          height: 4,
          format,
          isSrgb: false,
          hasAlpha: true,
          levels: [{ width: 4, height: 4, byteLength: 16 }],
          data: new Uint8Array(16),
        };
      },
    };
    registerNativeBasisTranscoder(backend);
    expect(getNativeBasisTranscoder()).toBe(backend);
    expect(hasNativeBasisTranscoder()).toBe(true);
    registerNativeBasisTranscoder(undefined);
    expect(getNativeBasisTranscoder()).toBeUndefined();
    expect(hasNativeBasisTranscoder()).toBe(false);
  });

  it('dispatches transcodeKtx2Packed and transcodeKtx2 through the registered native backend without WASM', async () => {
    const calls: Array<{ target: GPUTextureFormat; byteLength: number }> = [];
    const backing = new Uint8Array(32);
    backing.fill(0x5a, 0, 16);
    backing.fill(0xa5, 16, 32);

    registerNativeBasisTranscoder({
      async transcodeKtx2Async(bytes, targetFormat) {
        calls.push({ target: targetFormat, byteLength: bytes.byteLength });
        return {
          width: 8,
          height: 8,
          format: targetFormat,
          isSrgb: targetFormat.endsWith('-srgb'),
          hasAlpha: true,
          levels: [
            { width: 8, height: 8, byteLength: 16 },
            { width: 4, height: 4, byteLength: 16 },
          ],
          data: backing,
        };
      },
    });

    const parsed = fakeParsedKtx2(new Uint8Array([0xab, 0x4b, 0x54, 0x58]));
    const packedRes = await transcodeKtx2Packed(parsed, 'bc7-rgba-unorm-srgb');
    expect(packedRes.ok).toBe(true);
    if (!packedRes.ok) return;
    expect(packedRes.value.format).toBe('bc7-rgba-unorm-srgb');
    expect(packedRes.value.width).toBe(8);
    expect(packedRes.value.height).toBe(8);
    expect(packedRes.value.data).toBe(backing);
    expect(packedRes.value.levels).toEqual([
      { width: 8, height: 8, byteLength: 16 },
      { width: 4, height: 4, byteLength: 16 },
    ]);

    const perLevelRes = await transcodeKtx2(parsed, 'astc-4x4-unorm-srgb');
    expect(perLevelRes.ok).toBe(true);
    if (!perLevelRes.ok) return;
    expect(perLevelRes.value.format).toBe('astc-4x4-unorm-srgb');
    expect(perLevelRes.value.mips.length).toBe(2);
    expect(perLevelRes.value.mips[0]?.data.buffer).toBe(backing.buffer);
    expect(perLevelRes.value.mips[0]?.data[0]).toBe(0x5a);
    expect(perLevelRes.value.mips[1]?.data[0]).toBe(0xa5);
    expect(calls).toEqual([
      { target: 'bc7-rgba-unorm-srgb', byteLength: 4 },
      { target: 'astc-4x4-unorm-srgb', byteLength: 4 },
    ]);
  });

  it('returns structured transcode-failed Result when native backend throws', async () => {
    registerNativeBasisTranscoder({
      async transcodeKtx2Async() {
        throw new Error('corrupt uastc block');
      },
    });
    const res = await transcodeKtx2Packed(
      fakeParsedKtx2(new Uint8Array([1, 2, 3])),
      'bc7-rgba-unorm',
    );
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('transcode-failed');
  });
});
