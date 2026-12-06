import { afterEach, describe, expect, it } from 'vitest';
import {
  decompressZstd,
  getNativeBasisTranscoder,
  getNativeCodecHost,
  hasNativeCodecHost,
  parseKtx2,
  registerNativeBasisTranscoder,
  registerNativeCodecHost,
  unpackKtx2Precompressed,
} from '../index.js';

function makePrecompressedKtx2(
  vkFormat: number,
  width: number,
  height: number,
  levelPayload: Uint8Array,
  scheme: 0 | 2 = 0,
  uncompressedByteLength = levelPayload.byteLength,
): Uint8Array {
  const levelOffset = 80 + 24;
  const out = new Uint8Array(levelOffset + levelPayload.byteLength);
  const dv = new DataView(out.buffer);
  out.set([0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  dv.setUint32(12, vkFormat, true);
  dv.setUint32(16, 1, true);
  dv.setUint32(20, width, true);
  dv.setUint32(24, height, true);
  dv.setUint32(28, 0, true);
  dv.setUint32(32, 0, true);
  dv.setUint32(36, 1, true);
  dv.setUint32(40, 1, true);
  dv.setUint32(44, scheme, true);
  dv.setBigUint64(80, BigInt(levelOffset), true);
  dv.setBigUint64(88, BigInt(levelPayload.byteLength), true);
  dv.setBigUint64(96, BigInt(uncompressedByteLength), true);
  out.set(levelPayload, levelOffset);
  return out;
}

describe('unified NativeCodecHost and pre-compressed Zstd KTX2', () => {
  const prevGlobalNative = (globalThis as Record<string, unknown>).__forgeaxNative;

  afterEach(() => {
    registerNativeCodecHost(undefined);
    registerNativeBasisTranscoder(undefined);
    if (prevGlobalNative === undefined) {
      delete (globalThis as Record<string, unknown>).__forgeaxNative;
    } else {
      (globalThis as Record<string, unknown>).__forgeaxNative = prevGlobalNative;
    }
  });

  it('registers NativeCodecHost and bridges decompressZstd and unpackKtx2Precompressed', async () => {
    expect(hasNativeCodecHost()).toBe(false);
    const zstdCalls: number[] = [];
    const unpackCalls: number[] = [];

    registerNativeCodecHost({
      async transcodeKtx2Async(_bytes, targetFormat) {
        return {
          format: targetFormat,
          width: 4,
          height: 4,
          isSrgb: false,
          hasAlpha: true,
          levels: [{ width: 4, height: 4, byteLength: 16 }],
          data: new Uint8Array(16),
        };
      },
      async decompressZstdAsync(bytes) {
        zstdCalls.push(bytes.byteLength);
        return new Uint8Array([9, 8, 7, 6]);
      },
      async unpackNativeKtx2Async(bytes) {
        unpackCalls.push(bytes.byteLength);
        const data = new Uint8Array(16).fill(0xcd);
        return {
          format: 'bc7-rgba-unorm-srgb',
          width: 4,
          height: 4,
          isSrgb: true,
          hasAlpha: true,
          levels: [{ width: 4, height: 4, byteLength: 16 }],
          data,
        };
      },
    });

    expect(hasNativeCodecHost()).toBe(true);
    expect(getNativeBasisTranscoder()).toBeDefined();

    const zstdRes = await decompressZstd(new Uint8Array([0x28, 0xb5, 0x2f, 0xfd]));
    expect(zstdRes).toEqual({ ok: true, value: new Uint8Array([9, 8, 7, 6]) });
    expect(zstdCalls).toEqual([4]);

    const bc7Ktx2 = makePrecompressedKtx2(146, 4, 4, new Uint8Array(8), 2, 16);
    const parsed = parseKtx2(bc7Ktx2);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const unpacked = await unpackKtx2Precompressed(parsed.value);
    expect(unpacked.ok).toBe(true);
    if (!unpacked.ok) return;
    expect(unpacked.value.format).toBe('bc7-rgba-unorm-srgb');
    expect(unpacked.value.mips).toHaveLength(1);
    expect(unpacked.value.mips[0]?.data[0]).toBe(0xcd);
    expect(unpackCalls).toEqual([bc7Ktx2.byteLength]);
  });

  it('unpacks pre-compressed KTX2 on pure JS fallback when no NativeCodecHost is installed', async () => {
    const payload = new Uint8Array(16).fill(0x55);
    const astcKtx2 = makePrecompressedKtx2(158, 4, 4, payload, 0, 16);
    const parsed = parseKtx2(astcKtx2);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const unpacked = await unpackKtx2Precompressed(parsed.value);
    expect(unpacked.ok).toBe(true);
    if (!unpacked.ok) return;
    expect(unpacked.value.format).toBe('astc-4x4-unorm-srgb');
    expect(unpacked.value.mips[0]?.data).toEqual(payload);
  });

  it('auto-detects globalThis.__forgeaxNative Layer 2 C-ABI codec bindings transparently', async () => {
    const metaBytes = new TextEncoder().encode(
      JSON.stringify({
        numPoints: 3,
        index: { count: 3, arrayType: 'Uint16Array', byteOffset: 0, byteLength: 6 },
        attributes: [
          {
            name: 'position',
            itemSize: 3,
            arrayType: 'Float32Array',
            normalized: false,
            byteOffset: 8,
            byteLength: 36,
          },
        ],
      }),
    );
    const framed = new Uint8Array(4 + metaBytes.byteLength + 44);
    new DataView(framed.buffer).setUint32(0, metaBytes.byteLength, true);
    framed.set(metaBytes, 4);

    (globalThis as Record<string, unknown>).__forgeaxNative = {
      codecZstdDecompressSync: () => new Uint8Array([1, 2, 3]),
      codecDecodeMeshoptSync: () => new Uint8Array([4, 5, 6, 7]),
      codecDecodeDracoAsync: async () => framed,
    };

    const host = getNativeCodecHost();
    expect(host).toBeDefined();
    expect(host?.decompressZstdSync?.(new Uint8Array(1))).toEqual(new Uint8Array([1, 2, 3]));
    expect(host?.decodeMeshoptBufferSync?.(1, 4, new Uint8Array(1), 'ATTRIBUTES')).toEqual(
      new Uint8Array([4, 5, 6, 7]),
    );
    const draco = await host?.decodeDracoAsync?.(new Uint8Array([1, 2, 3, 4]));
    expect(draco?.numPoints).toBe(3);
    expect(draco?.index?.count).toBe(3);
    expect(draco?.attributes[0]?.name).toBe('position');
  });
});
