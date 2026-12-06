import { registerNativeCodecHost } from '@forgeax/engine-codec';
import { RGBA_ASTC_4x4_Format, RGBA_BPTC_Format, SRGBColorSpace } from 'three/src/Three.Core.js';
import { afterEach, describe, expect, it } from 'vitest';
import { MeshoptDecoder } from '../addons/libs/meshopt_decoder.module';
import { DRACOLoader } from '../addons/loaders/DRACOLoader';
import { KTX2Loader } from '../addons/loaders/KTX2Loader';

function makePrecompressedKtx2(vkFormat: number, width: number, height: number): ArrayBuffer {
  const payload = new Uint8Array(16).fill(0x33);
  const levelOffset = 80 + 24;
  const buf = new ArrayBuffer(levelOffset + payload.byteLength);
  const out = new Uint8Array(buf);
  const dv = new DataView(buf);
  out.set([0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  dv.setUint32(12, vkFormat, true);
  dv.setUint32(16, 1, true);
  dv.setUint32(20, width, true);
  dv.setUint32(24, height, true);
  dv.setUint32(28, 0, true);
  dv.setUint32(32, 0, true);
  dv.setUint32(36, 1, true);
  dv.setUint32(40, 1, true);
  dv.setUint32(44, 2, true); // Zstd supercompression
  dv.setBigUint64(80, BigInt(levelOffset), true);
  dv.setBigUint64(88, BigInt(payload.byteLength), true);
  dv.setBigUint64(96, 16n, true);
  out.set(payload, levelOffset);
  return buf;
}

describe('Three.js DRACOLoader, MeshoptDecoder, and KTX2Loader NativeCodecHost integration', () => {
  afterEach(() => {
    registerNativeCodecHost(undefined);
  });

  it('decodes Draco geometry via NativeCodecHost with Zero-WASM and Zero-Worker', async () => {
    const configs: string[] = [];
    const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    const indices = new Uint16Array([0, 1, 2]);
    const packed = new Uint8Array(8 + positions.byteLength);
    packed.set(new Uint8Array(indices.buffer), 0);
    packed.set(new Uint8Array(positions.buffer), 8);

    registerNativeCodecHost({
      async decodeDracoAsync(_bytes, configJson = '{}') {
        configs.push(configJson);
        return {
          numPoints: 3,
          index: { count: 3, arrayType: 'Uint16Array', byteOffset: 0, byteLength: 6 },
          attributes: [
            {
              name: 'position',
              itemSize: 3,
              arrayType: 'Float32Array',
              normalized: false,
              byteOffset: 8,
              byteLength: positions.byteLength,
            },
          ],
          data: packed,
        };
      },
    });

    const loader = new DRACOLoader();
    loader.setDecoderPath('/draco/').preload();
    const internal = loader as unknown as { decoderPending: unknown; workerPool: unknown[] };
    expect(internal.decoderPending).toBeNull();
    expect(internal.workerPool).toHaveLength(0);

    const geom = await new Promise<Awaited<ReturnType<DRACOLoader['decodeGeometry']>>>(
      (resolve, reject) => {
        loader.parse(new ArrayBuffer(16), resolve, reject);
      },
    );

    expect(configs).toHaveLength(1);
    expect(geom.index?.count).toBe(3);
    expect(Array.from(geom.index?.array ?? [])).toEqual([0, 1, 2]);
    const posAttr = geom.getAttribute('position');
    expect(posAttr.count).toBe(3);
    expect(posAttr.itemSize).toBe(3);
    expect(Array.from(posAttr.array)).toEqual([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    loader.dispose();
  });

  it('routes MeshoptDecoder sync and async calls through NativeCodecHost without WASM', async () => {
    const calls: Array<{ mode: string; filter: string; count: number; stride: number }> = [];
    registerNativeCodecHost({
      decodeMeshoptBufferSync(count, stride, _source, mode, filter = 'NONE') {
        calls.push({ mode, filter, count, stride });
        return new Uint8Array(count * stride).fill(0x2a);
      },
      async decodeMeshoptBufferAsync(count, stride, _source, mode, filter = 'NONE') {
        calls.push({ mode: `async:${mode}`, filter, count, stride });
        return new Uint8Array(count * stride).fill(0x7f);
      },
    });

    expect(MeshoptDecoder.supported).toBe(true);
    await MeshoptDecoder.ready;
    MeshoptDecoder.useWorkers(4);

    const target = new Uint8Array(12);
    MeshoptDecoder.decodeVertexBuffer(target, 3, 4, new Uint8Array([1, 2]), 'OCTAHEDRAL');
    expect(target[0]).toBe(0x2a);

    const idxTarget = new Uint8Array(6);
    MeshoptDecoder.decodeIndexBuffer(idxTarget, 3, 2, new Uint8Array([3, 4]));
    expect(idxTarget[5]).toBe(0x2a);

    const asyncOut = await MeshoptDecoder.decodeGltfBufferAsync(
      4,
      4,
      new Uint8Array([5, 6]),
      'ATTRIBUTES',
      'QUATERNION',
    );
    expect(asyncOut.byteLength).toBe(16);
    expect(asyncOut[0]).toBe(0x7f);
    expect(calls).toEqual([
      { mode: 'ATTRIBUTES', filter: 'OCTAHEDRAL', count: 3, stride: 4 },
      { mode: 'TRIANGLES', filter: 'NONE', count: 3, stride: 2 },
      { mode: 'async:ATTRIBUTES', filter: 'QUATERNION', count: 4, stride: 4 },
    ]);
  });

  it('unpacks non-Basis Zstd pre-compressed BC7 and ASTC KTX2 through NativeCodecHost', async () => {
    const formatsSeen: GPUTextureFormat[] = [];
    registerNativeCodecHost({
      async unpackNativeKtx2Async(bytes) {
        const vkFormat = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
          12,
          true,
        );
        const format: GPUTextureFormat =
          vkFormat === 146 ? 'bc7-rgba-unorm-srgb' : 'astc-4x4-unorm-srgb';
        formatsSeen.push(format);
        return {
          format,
          width: 4,
          height: 4,
          isSrgb: true,
          hasAlpha: true,
          levels: [{ width: 4, height: 4, byteLength: 16 }],
          data: new Uint8Array(16).fill(0xbe),
        };
      },
    });

    const loader = new KTX2Loader();
    const bc7Tex = await new Promise<Awaited<ReturnType<KTX2Loader['loadAsync']>>>(
      (resolve, reject) => {
        void loader.parse(makePrecompressedKtx2(146, 4, 4), resolve, reject);
      },
    );
    expect(bc7Tex.isCompressedTexture).toBe(true);
    expect(bc7Tex.format).toBe(RGBA_BPTC_Format);
    expect(bc7Tex.colorSpace).toBe(SRGBColorSpace);

    const astcTex = await new Promise<Awaited<ReturnType<KTX2Loader['loadAsync']>>>(
      (resolve, reject) => {
        void loader.parse(makePrecompressedKtx2(158, 4, 4), resolve, reject);
      },
    );
    expect(astcTex.format).toBe(RGBA_ASTC_4x4_Format);
    expect(formatsSeen).toEqual(['bc7-rgba-unorm-srgb', 'astc-4x4-unorm-srgb']);
  });
});
