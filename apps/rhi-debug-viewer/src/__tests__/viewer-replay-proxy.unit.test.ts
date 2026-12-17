import type { V7Tape } from '@forgeax/engine-rhi-debug';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openViewerReplay } from '../viewer-context';

function baseTape(rayQuery: boolean): V7Tape {
  return {
    header: { formatVersion: 7, rhiCaps: {}, eventCount: rayQuery ? 1 : 0, blobCount: 0 },
    bootstrap: [],
    events: rayQuery
      ? [
          {
            kind: 'createBlas',
            handleId: 'blas:1',
            desc: { flags: 0, geometries: [] },
          } as unknown as V7Tape['events'][number],
        ]
      : [],
    blobs: [],
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('viewer native replay proxy client', () => {
  it('prefers the native replay proxy for acceleration-structure tapes and hydrates base64 readbacks', async () => {
    const requestAdapter = vi.fn();
    vi.stubGlobal('navigator', { gpu: { requestAdapter } });

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/__forgeax-debug/replay/open') {
        return jsonResponse({ sessionId: 'sess-rt-1', provider: 'wgpu-native' });
      }
      if (url === '/__forgeax-debug/replay/inspect-work') {
        return jsonResponse({
          ok: true,
          value: {
            workIndex: 0,
            eventIndex: 1,
            passIndex: 0,
            attachment: {
              resourceId: 'tex:lumen',
              kind: 'texture',
              format: 'rgba8unorm',
              width: 1,
              height: 1,
              bytes: Buffer.from([12, 34, 56, 255]).toString('base64'),
              provenance: { generation: 1, resourceId: 'tex:lumen', subresource: null },
            },
          },
        });
      }
      if (url === '/__forgeax-debug/replay/read-resource') {
        return jsonResponse({
          ok: true,
          value: {
            resourceId: 'tex:radiance',
            kind: 'texture',
            format: 'rgba8unorm',
            width: 1,
            height: 1,
            bytes: Buffer.from([90, 80, 70, 255]).toString('base64'),
            provenance: { generation: 1, resourceId: 'tex:radiance', subresource: null },
          },
        });
      }
      if (url === '/__forgeax-debug/replay/close') {
        return jsonResponse({ ok: true });
      }
      return jsonResponse({ ok: false }, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    const replay = await openViewerReplay(baseTape(true), new Uint8Array([1, 2, 3, 4]));
    expect(requestAdapter).not.toHaveBeenCalled();
    expect(replay.capability).toEqual({
      kind: 'webgpu',
      message: 'Native replay proxy ready (wgpu-native)',
    });

    const work = await replay.inspectWork(0, ['pixels']);
    expect(work.ok).toBe(true);
    if (work.ok) {
      expect(work.value.attachment?.bytes).toEqual(new Uint8Array([12, 34, 56, 255]));
    }

    const read = await replay.readResource('tex:radiance', { mipLevel: 0, arrayLayer: 0 });
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect(read.value.bytes).toEqual(new Uint8Array([90, 80, 70, 255]));
    }

    await replay.dispose();
    await replay.dispose();
    const closeCalls = fetchMock.mock.calls.filter(
      ([url]) => String(url) === '/__forgeax-debug/replay/close',
    );
    expect(closeCalls).toHaveLength(1);
  });

  it('falls back to the replay proxy when navigator.gpu is unavailable, and degrades to no-webgpu on 404', async () => {
    vi.stubGlobal('navigator', { gpu: undefined });
    const okFetch = vi.fn(async (input: RequestInfo | URL) =>
      String(input) === '/__forgeax-debug/replay/open'
        ? jsonResponse({ sessionId: 'sess-dawn-1', provider: 'dawn' })
        : jsonResponse({ ok: true }),
    );
    vi.stubGlobal('fetch', okFetch);

    const proxied = await openViewerReplay(baseTape(false));
    expect(proxied.capability).toEqual({
      kind: 'webgpu',
      message: 'Native replay proxy ready (dawn)',
    });
    await proxied.dispose();

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('not found', { status: 404 })),
    );
    const degraded = await openViewerReplay(baseTape(false));
    expect(degraded.session).toBeNull();
    expect(degraded.capability.kind).toBe('no-webgpu');
  });
});
