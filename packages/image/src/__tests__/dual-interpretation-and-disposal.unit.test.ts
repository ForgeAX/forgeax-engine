import { afterEach, describe, expect, it, vi } from 'vitest';
import { decodeImageInBrowser } from '../image-decoder-browser.js';
import { imageImporter } from '../image-importer.js';
import { parseImage } from '../parse-image.js';
import { encodePng } from '../png-encoder.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('image dual color/data interpretation and native bitmap disposal', () => {
  it('preserves distinct srgb and linear interpretations and mip policies for identical PNG bytes', async () => {
    // 2x2 asymmetric pixels to verify orientation (top-left, top-right, bottom-left, bottom-right).
    const rgba = new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 128, 64, 32, 200]);
    const png = encodePng(2, 2, rgba);

    const parsedColor = parseImage(png, 'image/png', { colorSpace: 'srgb', mipmap: true }).unwrap();
    const parsedData = parseImage(png, 'image/png', {
      colorSpace: 'linear',
      mipmap: false,
    }).unwrap();
    expect(parsedColor.colorSpace).toBe('srgb');
    expect(parsedColor.mipmap).toBe(true);
    expect(parsedData.colorSpace).toBe('linear');
    expect(parsedData.mipmap).toBe(false);
    expect(Array.from(parsedColor.bytes)).toEqual(Array.from(rgba));
    expect(Array.from(parsedData.bytes)).toEqual(Array.from(rgba));

    const decodeImage = imageImporter.capabilities?.decodeImage;
    expect(decodeImage).toBeDefined();
    if (decodeImage === undefined) return;
    const colorCooked = await decodeImage(png, 'image/png', { colorSpace: 'srgb', mipmap: true });
    const dataCooked = await decodeImage(png, 'image/png', { colorSpace: 'linear', mipmap: false });
    expect(colorCooked.ok).toBe(true);
    expect(dataCooked.ok).toBe(true);
    if (!colorCooked.ok || !dataCooked.ok) return;

    expect(colorCooked.value.texture.format).toBe('rgba8unorm-srgb');
    expect(colorCooked.value.texture.colorSpace).toBe('srgb');
    expect(colorCooked.value.texture.mips).toEqual({ kind: 'generate' });

    expect(dataCooked.value.texture.format).toBe('rgba8unorm');
    expect(dataCooked.value.texture.colorSpace).toBe('linear');
    expect(dataCooked.value.texture.mips).toEqual({ kind: 'none' });
  });

  it('closes ImageBitmap when 2d context acquisition fails or getImageData throws', async () => {
    const closeSpy = vi.fn();
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => ({ width: 2, height: 2, close: closeSpy })),
    );
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        getContext() {
          return null;
        }
      },
    );

    const noCtx = await decodeImageInBrowser(new Uint8Array([1, 2, 3]), 'image/png');
    expect(noCtx.ok).toBe(false);
    expect(closeSpy).toHaveBeenCalledTimes(1);

    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        getContext() {
          return {
            drawImage() {},
            getImageData() {
              throw new Error('tainted canvas');
            },
          };
        }
      },
    );
    const readbackErr = await decodeImageInBrowser(new Uint8Array([1, 2, 3]), 'image/png');
    expect(readbackErr.ok).toBe(false);
    expect(closeSpy).toHaveBeenCalledTimes(2);
  });
});
