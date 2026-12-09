import { err, ok } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { createNativeImageBitmapFactory } from '../web-host/media.js';

describe('Async image decoding in createNativeImageBitmapFactory', () => {
  it('supports async RgbaImageDecoder and resize options', async () => {
    let calls = 0;
    const createBitmap = createNativeImageBitmapFactory(async (bytes) => {
      calls++;
      await Promise.resolve();
      if (bytes.byteLength === 0) return err(new Error('empty image'));
      return ok({
        width: 2,
        height: 2,
        data: new Uint8Array(16).fill(200),
      });
    });

    const bmp = await createBitmap(new Uint8Array([1, 2, 3, 4]));
    expect(calls).toBe(1);
    expect(bmp.width).toBe(2);
    expect(bmp.height).toBe(2);
    expect(bmp.data.byteLength).toBe(16);

    const resized = await createBitmap(
      { arrayBuffer: async () => new Uint8Array([9, 8]).buffer },
      { resizeWidth: 1, resizeHeight: 1 },
    );
    expect(calls).toBe(2);
    expect(resized.width).toBe(1);
    expect(resized.height).toBe(1);
    expect(resized.data.byteLength).toBe(4);

    await expect(createBitmap(new Uint8Array(0))).rejects.toThrow('empty image');
  });
});
