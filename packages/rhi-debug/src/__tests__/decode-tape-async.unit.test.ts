import { describe, expect, it } from 'vitest';
import { decodeTape, decodeTapeAsync, encodeTape, type Tape, tapeDigest } from '../index';

function makeSampleTape(): Tape {
  const compressible = new Uint8Array(32_768);
  for (let i = 0; i < compressible.length; i++) {
    compressible[i] = i % 17;
  }
  const smallRaw = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
  return {
    header: {
      rhiCaps: { timestampQuery: true },
      eventCount: 1,
      blobCount: 2,
    },
    bootstrap: [],
    events: [{ kind: 'frameMark', frameIdx: 0 }],
    blobs: [
      {
        hash: tapeDigest(compressible),
        bytes: compressible,
        compression: 'gzip',
      },
      {
        hash: tapeDigest(smallRaw),
        bytes: smallRaw,
        compression: 'none',
      },
    ],
  };
}

describe('decodeTapeAsync', () => {
  it('matches synchronous decodeTape byte-for-byte for gzip and uncompressed blobs', async () => {
    const tape = makeSampleTape();
    const encoded = encodeTape(tape);
    expect(encoded.ok).toBe(true);
    if (!encoded.ok) return;

    const syncRes = decodeTape(encoded.value);
    const asyncRes = await decodeTapeAsync(encoded.value);
    expect(syncRes.ok).toBe(true);
    expect(asyncRes.ok).toBe(true);
    if (!syncRes.ok || !asyncRes.ok) return;

    expect(asyncRes.value.header).toEqual(syncRes.value.header);
    expect(asyncRes.value.events).toEqual(syncRes.value.events);
    expect(asyncRes.value.blobs.length).toBe(syncRes.value.blobs.length);
    for (let i = 0; i < syncRes.value.blobs.length; i++) {
      expect(asyncRes.value.blobs[i]?.hash).toBe(syncRes.value.blobs[i]?.hash);
      expect(asyncRes.value.blobs[i]?.compression).toBe(syncRes.value.blobs[i]?.compression);
      expect(Array.from(asyncRes.value.blobs[i]?.bytes ?? [])).toEqual(
        Array.from(syncRes.value.blobs[i]?.bytes ?? []),
      );
    }
  });

  it('rejects tampered blob bytes with tape-invalid digest mismatch', async () => {
    const tape = makeSampleTape();
    const encoded = encodeTape(tape);
    expect(encoded.ok).toBe(true);
    if (!encoded.ok) return;

    const corrupted = encoded.value.slice();
    corrupted[corrupted.byteLength - 1] = (corrupted[corrupted.byteLength - 1] ?? 0) ^ 0xff;
    const res = await decodeTapeAsync(corrupted);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('tape-invalid');
    expect(String(res.error.detail.cause)).toMatch(/digest mismatch/i);
  });

  it('rejects truncated container bytes cleanly', async () => {
    const res = await decodeTapeAsync(new Uint8Array([1, 2, 3]));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe('tape-invalid');
  });
});
