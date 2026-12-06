import { describe, expect, it } from 'vitest';
import { FORGEAX_NATIVE_ABI_HASH, FORGEAX_NATIVE_ABI_VERSION } from '../abi-meta.generated.js';
import {
  createCabiNativeAddon,
  createNativeExtensionRegistry,
  type ForgeaxNativeCAbiHostWithAsync,
} from '../cabi-addon.js';

function makeMockHost(): ForgeaxNativeCAbiHostWithAsync {
  const registered = new Map<string, (method: string, payload: Uint8Array) => Uint8Array>();
  return {
    abiVersion: FORGEAX_NATIVE_ABI_VERSION,
    abiHash: FORGEAX_NATIVE_ABI_HASH,
    runtimeVersion: () => 'test-0.1',
    codecZstdDecompressSync: (bytes: Uint8Array) => Uint8Array.from([...bytes].reverse()),
    codecDecodeMeshoptSync: (count: number, stride: number) =>
      new Uint8Array(count * stride).fill(0x11),
    codecUnpackNativeKtx2Sync: () => {
      const meta = new TextEncoder().encode(
        JSON.stringify({
          format: 'bc7-rgba-unorm-srgb',
          width: 4,
          height: 4,
          isSrgb: true,
          hasAlpha: true,
          levels: [{ level: 0, width: 4, height: 4, byteOffset: 0, byteLength: 16 }],
        }),
      );
      const buf = new Uint8Array(4 + meta.byteLength + 16);
      new DataView(buf.buffer).setUint32(0, meta.byteLength, true);
      buf.set(meta, 4);
      buf.fill(0xee, 4 + meta.byteLength);
      return buf;
    },
    codecDecodeDracoAsync: async () => {
      const meta = new TextEncoder().encode(
        JSON.stringify({
          numPoints: 2,
          index: null,
          attributes: [
            {
              name: 'position',
              itemSize: 3,
              arrayType: 'Float32Array',
              normalized: false,
              byteOffset: 0,
              byteLength: 24,
            },
          ],
        }),
      );
      const buf = new Uint8Array(4 + meta.byteLength + 24);
      new DataView(buf.buffer).setUint32(0, meta.byteLength, true);
      buf.set(meta, 4);
      return buf;
    },
    extLoadLibrary: (path: string) => {
      const name = path.split('/').pop() ?? 'ext';
      registered.set(name, (method, payload) =>
        method === 'echo' ? payload : new Uint8Array([payload.byteLength]),
      );
      return name;
    },
    extListJson: () => JSON.stringify([...registered.keys()]),
    extHas: (name: string) => registered.has(name),
    extInvoke: (name: string, method: string, payload: Uint8Array) => {
      const handler = registered.get(name);
      if (!handler) throw new Error(`missing ext ${name}`);
      return handler(method, payload);
    },
    extUnregister: (name: string) => registered.delete(name),
  } as unknown as ForgeaxNativeCAbiHostWithAsync;
}

describe('Game Native Extension Registry SPI and C-ABI codec adapter', () => {
  it('loads, lists, invokes with TypedArray binary payloads, and unregisters extensions', () => {
    const host = makeMockHost();
    const registry = createNativeExtensionRegistry(host);
    expect(registry).toBeDefined();
    if (!registry) return;

    expect(registry.list()).toEqual([]);
    expect(registry.loadLibrary('/tmp/libgame_anim.dylib')).toBe('libgame_anim.dylib');
    expect(registry.has('libgame_anim.dylib')).toBe(true);
    expect(registry.list()).toEqual(['libgame_anim.dylib']);

    const floats = new Float32Array([1.5, -2.25]);
    const echoed = registry.invoke('libgame_anim.dylib', 'echo', floats);
    expect(echoed.byteLength).toBe(8);
    expect(new Float32Array(echoed.buffer, echoed.byteOffset, 2)).toEqual(floats);

    expect(registry.unregister('libgame_anim.dylib')).toBe(true);
    expect(registry.has('libgame_anim.dylib')).toBe(false);
  });

  it('exposes native KTX2 unpack, Zstd, Meshopt, and async Draco on CabiNativeAddonModule', async () => {
    const addon = createCabiNativeAddon(makeMockHost());
    expect(addon.decompressZstdNativeSync(new Uint8Array([1, 2, 3]))).toEqual(
      new Uint8Array([3, 2, 1]),
    );
    expect(addon.decodeMeshoptNativeSync(2, 4, new Uint8Array(1), 'ATTRIBUTES')).toEqual(
      new Uint8Array(8).fill(0x11),
    );
    const ktx2 = await addon.unpackNativeKtx2Async(new Uint8Array(16));
    expect(ktx2.format).toBe('bc7-rgba-unorm-srgb');
    expect(ktx2.data[0]).toBe(0xee);

    const draco = await addon.decodeDracoNativeAsync(new Uint8Array(16), '{}');
    expect(draco.numPoints).toBe(2);
    expect(draco.attributes[0]?.name).toBe('position');
  });
});
