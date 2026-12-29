import { createHash } from 'node:crypto';
import { decompressZstd } from '@forgeax/engine-codec/zstd';
import { ok } from '@forgeax/engine-types';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BundleStore } from '../internal/bundle-store';
import {
  clearDecodedArtifactCache,
  inspectDecodedArtifactCache,
  readArtifact,
  readBundledArtifact,
} from '../registry/artifact-io';

vi.mock('@forgeax/engine-codec/zstd', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@forgeax/engine-codec/zstd')>();
  return {
    ...actual,
    decompressZstd: vi.fn(),
  };
});

function sha256Prefixed(bytes: Uint8Array): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function makeBundleBytes(entries: readonly Uint8Array[]): Uint8Array {
  // FXBUNDL1 + u32le count + u32le lengths + payloads
  const magic = Buffer.from('FXBUNDL1', 'ascii');
  const headerLen = 8 + 4 + entries.length * 4;
  const bodyLen = entries.reduce((sum, e) => sum + e.byteLength, 0);
  const out = new Uint8Array(headerLen + bodyLen);
  out.set(magic, 0);
  const view = new DataView(out.buffer);
  view.setUint32(8, entries.length, true);
  let offset = headerLen;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry === undefined) continue;
    view.setUint32(12 + i * 4, entry.byteLength, true);
    out.set(entry, offset);
    offset += entry.byteLength;
  }
  return out;
}

afterEach(() => {
  clearDecodedArtifactCache();
  vi.restoreAllMocks();
  vi.mocked(decompressZstd).mockReset();
});

describe('Concurrent zstd .bin pack decompression deduplication & retirement (#7)', () => {
  it('decompresses a shared zstd .bin outer payload once across concurrent decodedRange GUID slices and releases cleanly', async () => {
    const sliceA = new TextEncoder().encode('alpha-texture-payload-0001');
    const sliceB = new TextEncoder().encode('bravo-mesh-payload-000002');
    const sliceC = new TextEncoder().encode('charlie-anim-payload-0003');
    const combinedDecoded = new Uint8Array(
      sliceA.byteLength + sliceB.byteLength + sliceC.byteLength,
    );
    combinedDecoded.set(sliceA, 0);
    combinedDecoded.set(sliceB, sliceA.byteLength);
    combinedDecoded.set(sliceC, sliceA.byteLength + sliceB.byteLength);

    const compressedOuter = new Uint8Array([40, 181, 47, 253, 1, 2, 3, 4, 5, 6]);
    const bundleBytes = makeBundleBytes([compressedOuter]);
    const bundleDigest = sha256Prefixed(bundleBytes);
    vi.mocked(decompressZstd).mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 5));
      return ok(combinedDecoded);
    });

    const fetcher = vi.fn(async () => new Response(bundleBytes));
    const mkReq = (guid: string, slice: Uint8Array, offset: number) => ({
      packageUrl: 'https://game.test/assets/main.pack.json',
      guid,
      artifactKey: 'body',
      descriptor: {
        path: 'bundles/shared-group.bin',
        mediaType: 'application/octet-stream',
        contentEncoding: 'zstd' as const,
        byteLength: slice.byteLength,
        byteRange: { offset: 16, length: compressedOuter.byteLength, bundleDigest },
        decodedRange: { offset, length: slice.byteLength },
        integrity: { algorithm: 'sha256' as const, digest: sha256Prefixed(slice) },
      },
    });

    const [resA, resB, resC] = await Promise.all([
      readArtifact(mkReq('11111111-1111-4111-8111-111111111111', sliceA, 0), fetcher),
      readArtifact(
        mkReq('22222222-2222-4222-8222-222222222222', sliceB, sliceA.byteLength),
        fetcher,
      ),
      readArtifact(
        mkReq(
          '33333333-3333-4333-8333-333333333333',
          sliceC,
          sliceA.byteLength + sliceB.byteLength,
        ),
        fetcher,
      ),
    ]);

    expect(resA.ok && [...resA.value]).toEqual([...sliceA]);
    expect(resB.ok && [...resB.value]).toEqual([...sliceB]);
    expect(resC.ok && [...resC.value]).toEqual([...sliceC]);
    expect(vi.mocked(decompressZstd)).toHaveBeenCalledTimes(1);

    expect(inspectDecodedArtifactCache().entries).toBe(1);
    expect(inspectDecodedArtifactCache().bytes).toBe(combinedDecoded.byteLength);

    clearDecodedArtifactCache();
    expect(inspectDecodedArtifactCache()).toMatchObject({ entries: 0, inflight: 0, bytes: 0 });
  });

  it('deduplicates zstd decompression across multiple GUIDs referencing the same FXBUNDL1 byteRange entry even across BundleStore instances', async () => {
    const sharedJson = new TextEncoder().encode(
      JSON.stringify({ materialSources: 'shared-material-graph' }),
    );
    const compressedEntry = new Uint8Array([40, 181, 47, 253, 9, 8, 7, 6]);
    const bundleBytes = makeBundleBytes([compressedEntry]);
    const bundleDigest = sha256Prefixed(bundleBytes);

    vi.mocked(decompressZstd).mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 5));
      return ok(sharedJson);
    });

    const fetcher = vi.fn(async () => new Response(bundleBytes));
    const mkBundleReq = (guid: string) => ({
      packageUrl: 'https://game.test/assets/main.pack.json',
      guid,
      artifactKey: 'material-sources/shared.json',
      descriptor: {
        path: 'bundles/pack.bin',
        mediaType: 'application/vnd.forgeax.material-sources+json',
        contentEncoding: 'zstd' as const,
        byteLength: sharedJson.byteLength,
        integrity: { algorithm: 'sha256' as const, digest: sha256Prefixed(sharedJson) },
        byteRange: { offset: 16, length: compressedEntry.byteLength, bundleDigest },
      },
    });

    const storeA = new BundleStore<unknown>();
    const storeB = new BundleStore<unknown>();
    const readOpts = {
      fetcher,
      url: 'https://game.test/assets/bundles/pack.bin',
      unreadable: (e: unknown) => e,
      rejected: (e: unknown) => e,
      invalid: (r: string) => new Error(r),
    };

    const [r1, r2] = await Promise.all([
      readBundledArtifact(storeA, mkBundleReq('aaaa1111-1111-4111-8111-111111111111'), readOpts),
      readBundledArtifact(storeB, mkBundleReq('bbbb2222-2222-4222-8222-222222222222'), readOpts),
    ]);
    expect(r1.ok && r2.ok).toBe(true);
    if (r1.ok && r2.ok) {
      expect([...r1.value]).toEqual([...sharedJson]);
      expect([...r2.value]).toEqual([...sharedJson]);
      // Must return independent ArrayBuffers so Worker Transferable postMessage never detaches a peer
      expect(r1.value.buffer).not.toBe(r2.value.buffer);
    }
    expect(vi.mocked(decompressZstd)).toHaveBeenCalledTimes(1);
    clearDecodedArtifactCache();
  });
});
