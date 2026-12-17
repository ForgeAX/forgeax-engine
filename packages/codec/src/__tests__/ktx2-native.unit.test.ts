import {
  decodeBc5ToRg8,
  inspectKtx2Native,
  type Ktx2Parsed,
  ktx2NativeTexture,
  ktx2PrecompressedFormat,
  parseKtx2,
  unpackKtx2Precompressed,
} from '@forgeax/engine-codec';
import { encodeKtx2Native, type Ktx2NativeEncodeOptions } from '@forgeax/engine-codec/encode';
import { describe, expect, it } from 'vitest';

// R: endpoints 200 > 100 (eight-value palette), texel 0 uses index 2.
// G: endpoints 10 <= 20 (six-value palette), texel 0 index 6 (0), texel 1 index 7 (255).
const BC5_BLOCK = new Uint8Array([200, 100, 0x02, 0, 0, 0, 0, 0, 10, 20, 0x3e, 0, 0, 0, 0, 0]);

async function ktx2(options: Ktx2NativeEncodeOptions): Promise<Uint8Array> {
  const encoded = await encodeKtx2Native(options);
  if (!encoded.ok) throw new Error(encoded.error.code);
  return encoded.value;
}

function parse(bytes: Uint8Array): Ktx2Parsed {
  const parsed = parseKtx2(bytes);
  if (!parsed.ok) throw new Error(parsed.error.code);
  return parsed.value;
}

function patchU32(bytes: Uint8Array, offset: number, value: number): Uint8Array {
  const copy = bytes.slice();
  new DataView(copy.buffer).setUint32(offset, value, true);
  return copy;
}

function withTransfer(bytes: Uint8Array, transfer: number): Uint8Array {
  const copy = bytes.slice();
  const dfd = new DataView(copy.buffer).getUint32(48, true);
  copy[dfd + 14] = transfer;
  return copy;
}

const rg8Levels = [
  Uint8Array.from({ length: 4 * 2 * 2 }, (_, i) => i * 7),
  Uint8Array.from({ length: 2 * 1 * 2 }, (_, i) => 200 + i),
  Uint8Array.from([9, 8]),
];

describe('non-Basis RG8 / BC5 KTX2', () => {
  it('admits a linear RG8 chain and unwraps every level base first', async () => {
    for (const supercompression of ['none', 'zstd'] as const) {
      const parsed = parse(
        await ktx2({
          format: 'rg8unorm',
          width: 4,
          height: 2,
          levels: rg8Levels,
          supercompression,
        }),
      );
      expect(inspectKtx2Native(parsed)).toEqual({
        ok: true,
        value: { format: 'rg8unorm', width: 4, height: 2, levelCount: 3 },
      });
      const texture = await ktx2NativeTexture(parsed);
      if (!texture.ok) throw new Error(texture.error.code);
      expect(texture.value.format).toBe('rg8unorm');
      expect(texture.value.mips.map((mip) => [mip.width, mip.height])).toEqual([
        [4, 2],
        [2, 1],
        [1, 1],
      ]);
      expect(texture.value.mips.map((mip) => [...mip.data])).toEqual(
        rg8Levels.map((level) => [...level]),
      );
    }
  });

  it('keeps BC5 blocks, or decodes them to RG8 and RGBA8 for devices without BC', async () => {
    const parsed = parse(
      await ktx2({ format: 'bc5-rg-unorm', width: 4, height: 4, levels: [BC5_BLOCK] }),
    );
    const blocks = await ktx2NativeTexture(parsed);
    if (!blocks.ok) throw new Error(blocks.error.code);
    expect(blocks.value.format).toBe('bc5-rg-unorm');
    expect([...(blocks.value.mips[0]?.data ?? [])]).toEqual([...BC5_BLOCK]);

    const rg = await ktx2NativeTexture(parsed, 'rg8unorm');
    if (!rg.ok) throw new Error(rg.error.code);
    const texels = rg.value.mips[0]?.data ?? new Uint8Array();
    expect([...texels.subarray(0, 6)]).toEqual([186, 0, 200, 255, 200, 10]);
    expect(texels).toEqual(decodeBc5ToRg8(BC5_BLOCK, 4, 4));

    const rgba = await ktx2NativeTexture(parsed, 'rgba8unorm');
    if (!rgba.ok) throw new Error(rgba.error.code);
    expect([...(rgba.value.mips[0]?.data.subarray(0, 8) ?? [])]).toEqual([
      186, 0, 0, 255, 200, 255, 0, 255,
    ]);
    expect(await ktx2NativeTexture(parsed, 'bc7-rgba-unorm')).toMatchObject({
      ok: false,
      error: { code: 'transcode-failed' },
    });
  });

  it('decodes partial edge blocks without writing outside the image', () => {
    expect([...decodeBc5ToRg8(BC5_BLOCK, 1, 1)]).toEqual([186, 0]);
  });

  it.each([
    ['srgb-transfer', async () => withTransfer(await rg8(), 2)],
    ['transfer-function', async () => withTransfer(await rg8(), 0)],
    ['format', async () => patchU32(await rg8(), 12, 37)],
    ['shape', async () => patchU32(await rg8(), 32, 2)],
    ['scheme', async () => patchU32(await rg8(), 44, 1)],
    ['level-length', async () => patchU32(await rg8(), 80 + 8, 3)],
  ] as const)('rejects %s with ktx2-native-unsupported', async (reason, build) => {
    const parsed = parse(await build());
    const failure = { ok: false, error: { code: 'ktx2-native-unsupported', detail: { reason } } };
    expect(inspectKtx2Native(parsed)).toMatchObject(failure);
    expect(await ktx2NativeTexture(parsed)).toMatchObject(failure);
  });

  it('refuses to write an incomplete level chain', async () => {
    expect(
      await encodeKtx2Native({
        format: 'rg8unorm',
        width: 4,
        height: 2,
        levels: [rg8Levels[1] ?? new Uint8Array()],
      }),
    ).toMatchObject({ ok: false, error: { code: 'ktx2-encode-failed' } });
  });

  it('unpacks precompressed ASTC 6x6 unorm and sRGB KTX2 with non-multiple-of-6 mip dimensions', async () => {
    // 16x16 -> ceil(16/6)=3 => 3*3*16=144 bytes; 8x8 -> 2*2*16=64; 4x4 -> 1*1*16=16.
    const lvl0 = new Uint8Array(3 * 3 * 16).fill(0x61);
    const lvl1 = new Uint8Array(2 * 2 * 16).fill(0x62);
    const lvl2 = new Uint8Array(16).fill(0x63);
    const buildAstc6x6 = (vkFormat: number): Uint8Array => {
      const levels = [lvl0, lvl1, lvl2];
      const dataOff = 80 + levels.length * 24;
      const total = levels.reduce((a, b) => a + b.byteLength, 0);
      const out = new Uint8Array(dataOff + total);
      const dv = new DataView(out.buffer);
      out.set([0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a], 0);
      dv.setUint32(12, vkFormat, true);
      dv.setUint32(16, 1, true);
      dv.setUint32(20, 16, true);
      dv.setUint32(24, 16, true);
      dv.setUint32(36, 1, true);
      dv.setUint32(40, levels.length, true);
      let cursor = dataOff;
      for (let i = 0; i < levels.length; i++) {
        const l = levels[i];
        if (!l) continue;
        const entry = 80 + i * 24;
        dv.setBigUint64(entry, BigInt(cursor), true);
        dv.setBigUint64(entry + 8, BigInt(l.byteLength), true);
        dv.setBigUint64(entry + 16, BigInt(l.byteLength), true);
        out.set(l, cursor);
        cursor += l.byteLength;
      }
      return out;
    };

    for (const [vkFormat, expectedFormat] of [
      [165, 'astc-6x6-unorm'],
      [166, 'astc-6x6-unorm-srgb'],
    ] as const) {
      const parsed = parse(buildAstc6x6(vkFormat));
      expect(ktx2PrecompressedFormat(parsed)).toBe(expectedFormat);
      const res = await unpackKtx2Precompressed(parsed);
      expect(res.ok).toBe(true);
      if (!res.ok) continue;
      expect(res.value.format).toBe(expectedFormat);
      expect(res.value.width).toBe(16);
      expect(res.value.height).toBe(16);
      expect(res.value.mips.map((m) => [m.width, m.height, m.data.byteLength])).toEqual([
        [16, 16, 144],
        [8, 8, 64],
        [4, 4, 16],
      ]);
      expect(res.value.mips[0]?.data).toEqual(lvl0);
      expect(res.value.mips[1]?.data).toEqual(lvl1);
      expect(res.value.mips[2]?.data).toEqual(lvl2);
    }
  });
});

function rg8(): Promise<Uint8Array> {
  return ktx2({ format: 'rg8unorm', width: 4, height: 2, levels: rg8Levels });
}
