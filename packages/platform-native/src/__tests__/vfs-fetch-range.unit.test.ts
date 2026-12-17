import { describe, expect, it, vi } from 'vitest';
import type { NativeVfsByteRange, NativeVfsReadResult } from '../spi.js';
import { createNativeVfsFetch } from '../web-host/media.js';

describe('createNativeVfsFetch async & HTTP Range support', () => {
  const sample = Uint8Array.from({ length: 256 }, (_, i) => i);

  it('uses async candidate reader and returns 206 Partial Content for byte ranges', async () => {
    const calls: Array<{
      candidates: readonly string[];
      range: NativeVfsByteRange | null | undefined;
    }> = [];
    const readAssetCandidatesAsync = vi.fn(
      async (
        candidates: readonly string[],
        range?: NativeVfsByteRange | null,
      ): Promise<NativeVfsReadResult> => {
        calls.push({ candidates, range });
        if (!candidates.includes('bundle/tex/wall.ktx2')) {
          return {
            status: 404,
            totalLength: 0,
            rangeStart: 0,
            rangeEnd: 0,
            bytes: new Uint8Array(0),
          };
        }
        if (!range) {
          return {
            status: 200,
            totalLength: sample.byteLength,
            rangeStart: 0,
            rangeEnd: sample.byteLength - 1,
            bytes: sample.slice(),
          };
        }
        const start = range.start < 0 ? Math.max(0, sample.byteLength + range.start) : range.start;
        if (start >= sample.byteLength) {
          return {
            status: 416,
            totalLength: sample.byteLength,
            rangeStart: 0,
            rangeEnd: 0,
            bytes: new Uint8Array(0),
          };
        }
        const end =
          range.end < 0 ? sample.byteLength - 1 : Math.min(range.end, sample.byteLength - 1);
        return {
          status: 206,
          totalLength: sample.byteLength,
          rangeStart: start,
          rangeEnd: end,
          bytes: sample.slice(start, end + 1),
        };
      },
    );
    const syncRead = vi.fn(() => {
      throw new Error(
        'sync readAsset must not be called when readAssetCandidatesAsync is available',
      );
    });
    const syncExists = vi.fn(() => {
      throw new Error(
        'sync assetExists must not be called when readAssetCandidatesAsync is available',
      );
    });

    const fetchFn = createNativeVfsFetch({
      origin: 'https://native.local',
      spi: {
        assetExists: syncExists,
        readAsset: syncRead,
        readAssetCandidatesAsync,
      },
    });

    // Prefix range (KTX2 mip probe / chunked asset stream style)
    const r206 = await fetchFn('https://native.local/tex/wall.ktx2', {
      headers: { Range: 'bytes=0-63' },
    });
    expect(r206.status).toBe(206);
    expect(r206.headers.get('content-range')).toBe('bytes 0-63/256');
    expect(r206.headers.get('accept-ranges')).toBe('bytes');
    const etag206 = r206.headers.get('etag');
    expect(etag206).toBeTruthy();
    expect(etag206?.startsWith('"')).toBe(true);
    expect(etag206?.startsWith('W/')).toBe(false);
    const buf206 = new Uint8Array(await r206.arrayBuffer());
    expect(buf206).toEqual(sample.subarray(0, 64));
    expect(calls[0]?.range).toEqual({ start: 0, end: 63 });

    // Consecutive chunk with matching If-Range returns 206 with identical strong ETag
    const rChunk2 = await fetchFn('https://native.local/tex/wall.ktx2?v=1', {
      headers: { Range: 'bytes=64-127', 'If-Range': etag206 ?? '' },
    });
    expect(rChunk2.status).toBe(206);
    expect(rChunk2.headers.get('content-range')).toBe('bytes 64-127/256');
    expect(rChunk2.headers.get('etag')).toBe(etag206);
    expect(new Uint8Array(await rChunk2.arrayBuffer())).toEqual(sample.subarray(64, 128));

    // Mismatched If-Range falls back to 200 OK full payload per RFC 9110 §13.1.5
    const rStale = await fetchFn('https://native.local/tex/wall.ktx2', {
      headers: { Range: 'bytes=64-127', 'If-Range': '"stale-etag"' },
    });
    expect(rStale.status).toBe(200);
    expect(rStale.headers.get('etag')).toBe(etag206);
    expect(new Uint8Array(await rStale.arrayBuffer())).toEqual(sample);

    // Suffix range (bytes=-16)
    const rSuffix = await fetchFn('https://native.local/tex/wall.ktx2', {
      headers: new Headers({ range: 'bytes=-16' }),
    });
    expect(rSuffix.status).toBe(206);
    expect(rSuffix.headers.get('content-range')).toBe('bytes 240-255/256');
    expect(rSuffix.headers.get('etag')).toBe(etag206);
    expect(new Uint8Array(await rSuffix.arrayBuffer())).toEqual(sample.subarray(240, 256));

    // Out-of-bounds range -> 416
    const r416 = await fetchFn('https://native.local/tex/wall.ktx2', {
      headers: [['Range', 'bytes=500-600']],
    });
    expect(r416.status).toBe(416);
    expect(r416.headers.get('content-range')).toBe('bytes */256');

    // Full read -> 200 with matching strong ETag
    const r200 = await fetchFn('https://native.local/tex/wall.ktx2');
    expect(r200.status).toBe(200);
    expect(r200.headers.get('etag')).toBe(etag206);
    expect(new Uint8Array(await r200.arrayBuffer())).toEqual(sample);

    // Missing -> 404
    const r404 = await fetchFn('https://native.local/tex/missing.ktx2');
    expect(r404.status).toBe(404);

    expect(syncRead).not.toHaveBeenCalled();
    expect(syncExists).not.toHaveBeenCalled();
  });

  it('honors HTTP Range, strong ETag, and If-Range cleanly in sync fallback mode', async () => {
    const store = new Map<string, Uint8Array>([['bundle/a.bin', sample]]);
    const fetchFn = createNativeVfsFetch({
      origin: 'https://native.local',
      spi: {
        assetExists: (p) => store.has(p),
        readAsset: (p) => {
          const v = store.get(p);
          if (!v) throw new Error('ENOENT');
          return v;
        },
      },
    });

    const r = await fetchFn('https://native.local/a.bin', { headers: { Range: 'bytes=10-19' } });
    expect(r.status).toBe(206);
    expect(r.headers.get('content-range')).toBe('bytes 10-19/256');
    const etag = r.headers.get('etag');
    expect(etag).toBeTruthy();
    expect(etag?.startsWith('"')).toBe(true);
    expect(new Uint8Array(await r.arrayBuffer())).toEqual(sample.subarray(10, 20));

    const rMatch = await fetchFn('https://native.local/a.bin', {
      headers: { Range: 'bytes=20-29', 'If-Range': etag ?? '' },
    });
    expect(rMatch.status).toBe(206);
    expect(rMatch.headers.get('etag')).toBe(etag);

    const rMismatch = await fetchFn('https://native.local/a.bin', {
      headers: { Range: 'bytes=20-29', 'If-Range': '"wrong"' },
    });
    expect(rMismatch.status).toBe(200);
    expect(new Uint8Array(await rMismatch.arrayBuffer())).toEqual(sample);

    const oob = await fetchFn('https://native.local/a.bin', { headers: { Range: 'bytes=300-' } });
    expect(oob.status).toBe(416);
  });
});
