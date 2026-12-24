import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  _setBasisTranscoderImporter,
  DEFAULT_MAX_TRANSCODE_OUTPUT_BYTES,
  transcodeBasis,
  transcodeKtx2Packed,
} from '../basis-transcoder.js';
import type { Ktx2Parsed } from '../ktx2.js';
import type { BasisTranscoderModule } from '../wasm/basis-types.js';
import { _setZstdImporter, decompressZstd } from '../zstd.js';

afterEach(() => {
  _setZstdImporter();
  _setBasisTranscoderImporter();
});

describe('codec decode/encode separation, bounded output, and resource disposal', () => {
  it('main entry keeps authoring encoders isolated and does not eagerly initialize codecs', async () => {
    const main = (await import('../index.js')) as Record<string, unknown>;
    expect(main.compressZstd).toBeUndefined();
    expect(main.basisEncode).toBeUndefined();
    expect(typeof main.decompressZstd).toBe('function');
    expect(typeof main.transcodeKtx2Packed).toBe('function');
  });

  it('enforces maxOutputBytes on zstd decode and recovers cleanly after transient init failure', async () => {
    let attempts = 0;
    _setZstdImporter(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('transient startup failure');
      return () => new Uint8Array(64);
    });

    const failedInit = await decompressZstd(new Uint8Array([1, 2, 3]));
    expect(failedInit.ok).toBe(false);
    if (!failedInit.ok) expect(failedInit.error.code).toBe('codec-init-failed');

    const rejected = await decompressZstd(new Uint8Array([1, 2, 3]), { maxOutputBytes: 32 });
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.error.code).toBe('decompression-failed');

    const accepted = await decompressZstd(new Uint8Array([1, 2, 3]), { maxOutputBytes: 64 });
    expect(accepted.ok).toBe(true);
    if (accepted.ok) expect(accepted.value.byteLength).toBe(64);
    expect(attempts).toBe(2);
  });

  it('rejects oversized KTX2/Basis transcode targets before allocation and disposes native handles', async () => {
    const closeSpy = vi.fn();
    const deleteSpy = vi.fn();
    const transcodeSpy = vi.fn(() => 1);
    const fakeModule = {
      initializeBasis: vi.fn(),
      transcoder_texture_format: {
        cTFRGBA32: { value: 13 },
      },
      KTX2File: class {
        isValid() {
          return true;
        }
        startTranscoding() {
          return 1;
        }
        getLevels() {
          return 1;
        }
        getWidth() {
          return 4;
        }
        getHeight() {
          return 4;
        }
        getImageLevelInfo() {
          return { origWidth: 4, origHeight: 4 };
        }
        getImageTranscodedSizeInBytes() {
          return DEFAULT_MAX_TRANSCODE_OUTPUT_BYTES + 16;
        }
        transcodeImage = transcodeSpy;
        close = closeSpy;
        delete = deleteSpy;
      },
      BasisFile: class {
        getNumImages() {
          return 1;
        }
        getNumLevels() {
          return 2;
        }
        startTranscoding() {
          return 1;
        }
        getImageWidth() {
          return 4;
        }
        getImageHeight() {
          return 4;
        }
        getImageTranscodedSizeInBytes() {
          return DEFAULT_MAX_TRANSCODE_OUTPUT_BYTES + 16;
        }
        transcodeImage = transcodeSpy;
        close = closeSpy;
        delete = deleteSpy;
      },
    } as unknown as BasisTranscoderModule;

    _setBasisTranscoderImporter(async () => fakeModule);

    const parsed = {
      rawBytes: new Uint8Array(80),
      header: {} as Ktx2Parsed['header'],
      levels: [],
      dfd: undefined,
    } as unknown as Ktx2Parsed;

    const ktx2Res = await transcodeKtx2Packed(parsed, 'rgba8unorm');
    expect(ktx2Res.ok).toBe(false);
    if (!ktx2Res.ok) expect(ktx2Res.error.code).toBe('transcode-failed');
    expect(transcodeSpy).not.toHaveBeenCalled();
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(deleteSpy).toHaveBeenCalledTimes(1);

    const basisRes = await transcodeBasis(new Uint8Array(80), 'rgba8unorm');
    expect(basisRes.ok).toBe(false);
    if (!basisRes.ok) expect(basisRes.error.code).toBe('transcode-failed');
    expect(closeSpy).toHaveBeenCalledTimes(2);
    expect(deleteSpy).toHaveBeenCalledTimes(2);
  });

  it('aborts transcodeBasis cooperatively and still closes/deletes native BasisFile handle', async () => {
    const closeSpy = vi.fn();
    const deleteSpy = vi.fn();
    const fakeModule = {
      initializeBasis: vi.fn(),
      transcoder_texture_format: { cTFRGBA32: { value: 13 } },
      BasisFile: class {
        getNumImages() {
          return 1;
        }
        getNumLevels() {
          return 2;
        }
        startTranscoding() {
          return 1;
        }
        getImageWidth() {
          return 2;
        }
        getImageHeight() {
          return 2;
        }
        getImageTranscodedSizeInBytes() {
          return 16;
        }
        transcodeImage() {
          return 1;
        }
        close = closeSpy;
        delete = deleteSpy;
      },
    } as unknown as BasisTranscoderModule;
    _setBasisTranscoderImporter(async () => fakeModule);

    await expect(
      transcodeBasis(new Uint8Array(80), 'rgba8unorm', {
        aborted: true,
        yield: async () => {},
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(deleteSpy).toHaveBeenCalledTimes(1);
  });
});
