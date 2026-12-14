import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { err, ok } from '@forgeax/engine-types';
import { describe, expect, it, vi } from 'vitest';
import { createRhiDebugError } from '../../errors';
import { encodeTape } from '../../protocol/codec';
import type { Tape } from '../../protocol/types';
import { RHITAPE_MIME } from '../../protocol/upload';
import type { ReplayReadbackResult } from '../../replay/readback';
import type { WorkInspection } from '../../replay/session';
import {
  createReplayProxyController,
  dispatchReplayProxyRoute,
  REPLAY_CLOSE_ROUTE,
  REPLAY_INSPECT_WORK_ROUTE,
  REPLAY_OPEN_ROUTE,
  REPLAY_READ_RESOURCE_ROUTE,
  type ReplayProxySessionHandle,
  vitePluginRhiDebug,
} from '../index';

function sampleTapeBytes(): Uint8Array {
  const tape: Tape = {
    header: { formatVersion: 7, rhiCaps: {}, eventCount: 0, blobCount: 0 },
    bootstrap: [],
    events: [],
    blobs: [],
  };
  return encodeTape(tape).unwrap();
}

function makeMockHandle(
  provider: 'wgpu-native' | 'dawn',
  overrides?: Partial<ReplayProxySessionHandle['session']>,
) {
  const dispose = vi.fn(async () => ok(undefined));
  const readback: ReplayReadbackResult = {
    resourceId: 'tex:color',
    kind: 'texture',
    format: 'rgba8unorm',
    width: 1,
    height: 1,
    bytes: new Uint8Array([10, 20, 30, 255]),
    provenance: { generation: 1, resourceId: 'tex:color', subresource: null },
  };
  const inspection: WorkInspection = {
    workIndex: 0,
    eventIndex: 2,
    passIndex: 0,
    attachment: readback,
    outputs: [
      {
        name: 'color0',
        role: 'color',
        result: ok(readback),
      },
    ],
  };
  const inspectWork = vi.fn(async () => ok(inspection));
  const readResource = vi.fn(async () => ok(readback));
  const handle: ReplayProxySessionHandle = {
    provider,
    session: {
      inspectWork: overrides?.inspectWork ?? inspectWork,
      readResource: overrides?.readResource ?? readResource,
      dispose,
    },
    dispose,
  };
  return { handle, inspectWork, readResource, dispose, readback };
}

describe('vite replay proxy controller', () => {
  it('supports open, inspect-work, read-resource with base64 bytes, and close', async () => {
    const mock = makeMockHandle('wgpu-native');
    const openSession = vi.fn(async () => ok(mock.handle));
    const controller = createReplayProxyController({ openSession });

    const opened = await controller.open(RHITAPE_MIME, sampleTapeBytes());
    expect(opened.status).toBe(200);
    const { sessionId, provider } = opened.body as { sessionId: string; provider: string };
    expect(provider).toBe('wgpu-native');
    expect(typeof sessionId).toBe('string');
    expect(openSession).toHaveBeenCalledTimes(1);

    const inspected = await controller.inspectWork({
      sessionId,
      workIndex: 0,
      fields: ['pixels', 'outputs'],
    });
    expect(inspected.status).toBe(200);
    const inspectedBody = inspected.body as {
      ok: true;
      value: {
        attachment: { bytes: string };
        outputs: readonly { result: { ok: true; value: { bytes: string } } }[];
      };
    };
    expect(inspectedBody.ok).toBe(true);
    expect(Buffer.from(inspectedBody.value.attachment.bytes, 'base64')).toEqual(
      Buffer.from([10, 20, 30, 255]),
    );
    expect(Buffer.from(inspectedBody.value.outputs[0]?.result.value.bytes ?? '', 'base64')).toEqual(
      Buffer.from([10, 20, 30, 255]),
    );
    expect(mock.inspectWork).toHaveBeenCalledWith(0, ['pixels', 'outputs']);

    const read = await controller.readResource({
      sessionId,
      resourceId: 'tex:color',
      subresource: { mipLevel: 0, arrayLayer: 0, aspect: 'all' },
    });
    expect(read.status).toBe(200);
    const readBody = read.body as { ok: true; value: { bytes: string; format: string } };
    expect(readBody.ok).toBe(true);
    expect(readBody.value.format).toBe('rgba8unorm');
    expect(Buffer.from(readBody.value.bytes, 'base64')).toEqual(Buffer.from([10, 20, 30, 255]));
    expect(mock.readResource).toHaveBeenCalledWith('tex:color', {
      mipLevel: 0,
      arrayLayer: 0,
      aspect: 'all',
    });

    const closed = await controller.close({ sessionId });
    expect(closed).toEqual({ status: 200, body: { ok: true } });
    expect(mock.dispose).toHaveBeenCalledTimes(1);

    const afterClose = await controller.readResource({ sessionId, resourceId: 'tex:color' });
    expect(afterClose.status).toBe(404);
    expect((afterClose.body as { ok: boolean }).ok).toBe(false);
  });

  it('evicts and disposes the previous session when opening a new one', async () => {
    const first = makeMockHandle('dawn');
    const second = makeMockHandle('wgpu-native');
    const openSession = vi
      .fn()
      .mockResolvedValueOnce(ok(first.handle))
      .mockResolvedValueOnce(ok(second.handle));
    const controller = createReplayProxyController({ openSession });

    const r1 = await controller.open('application/octet-stream', sampleTapeBytes());
    const id1 = (r1.body as { sessionId: string }).sessionId;

    const r2 = await controller.open(RHITAPE_MIME, sampleTapeBytes());
    const id2 = (r2.body as { sessionId: string }).sessionId;

    expect(id2).not.toBe(id1);
    expect(first.dispose).toHaveBeenCalledTimes(1);
    expect(second.dispose).not.toHaveBeenCalled();

    const stale = await controller.inspectWork({ sessionId: id1, workIndex: 0 });
    expect(stale.status).toBe(404);

    const active = await controller.inspectWork({ sessionId: id2, workIndex: 0 });
    expect(active.status).toBe(200);

    await controller.dispose();
    expect(second.dispose).toHaveBeenCalledTimes(1);
  });

  it('validates content-type, tape bytes, and structured replay errors', async () => {
    const readbackError = createRhiDebugError('readback-unsupported', {
      stage: 'readback',
      reason: 'compressed texture',
    });
    const mock = makeMockHandle('dawn', {
      readResource: vi.fn(async () => err(readbackError)),
    });
    const controller = createReplayProxyController({
      openSession: vi.fn(async () => ok(mock.handle)),
    });

    const badMime = await controller.open('application/json', sampleTapeBytes());
    expect(badMime.status).toBe(400);

    const badTape = await controller.open(RHITAPE_MIME, new Uint8Array([1, 2, 3, 4]));
    expect(badTape.status).toBe(400);

    const opened = await controller.open(RHITAPE_MIME, sampleTapeBytes());
    const { sessionId } = opened.body as { sessionId: string };

    const invalidJson = await dispatchReplayProxyRoute(
      controller,
      REPLAY_READ_RESOURCE_ROUTE,
      'application/json',
      new TextEncoder().encode('{not-json'),
    );
    expect(invalidJson.status).toBe(400);

    const structuredErr = await dispatchReplayProxyRoute(
      controller,
      REPLAY_READ_RESOURCE_ROUTE,
      'application/json',
      new TextEncoder().encode(JSON.stringify({ sessionId, resourceId: 'tex:bc7' })),
    );
    expect(structuredErr.status).toBe(200);
    expect(structuredErr.body).toEqual({ ok: false, error: readbackError });

    const closeViaDispatch = await dispatchReplayProxyRoute(
      controller,
      REPLAY_CLOSE_ROUTE,
      'application/json',
      new TextEncoder().encode(JSON.stringify({ sessionId })),
    );
    expect(closeViaDispatch).toEqual({ status: 200, body: { ok: true } });
    expect(mock.dispose).toHaveBeenCalledTimes(1);
  });
});

describe('vitePluginRhiDebug replayProxy opt-in', () => {
  type Middleware = (req: IncomingMessage, res: ServerResponse, next: () => void) => Promise<void>;

  it('does not register replay proxy middleware by default', async () => {
    const middlewares: Middleware[] = [];
    const plugin = vitePluginRhiDebug();
    if (typeof plugin.configureServer !== 'function') throw new Error('missing configureServer');
    plugin.configureServer.call(
      undefined as never,
      { middlewares: { use: (handler: Middleware) => middlewares.push(handler) } } as never,
    );
    expect(middlewares).toHaveLength(1);

    const next = vi.fn();
    await middlewares[0]?.(
      {
        method: 'POST',
        url: REPLAY_OPEN_ROUTE,
        headers: {},
        async *[Symbol.asyncIterator]() {},
      } as unknown as IncomingMessage,
      {} as ServerResponse,
      next,
    );
    expect(next).toHaveBeenCalledOnce();
  });

  it('registers replay proxy middleware and server close cleanup when replayProxy is true', async () => {
    const middlewares: Middleware[] = [];
    const httpServer = new EventEmitter();
    const plugin = vitePluginRhiDebug({ replayProxy: true });
    if (typeof plugin.configureServer !== 'function') throw new Error('missing configureServer');
    plugin.configureServer.call(
      undefined as never,
      {
        httpServer,
        middlewares: { use: (handler: Middleware) => middlewares.push(handler) },
      } as never,
    );
    expect(middlewares).toHaveLength(2);
    expect(httpServer.listenerCount('close')).toBe(1);

    let statusCode = 0;
    const headers = new Map<string, string>();
    let endedBody = '';
    const next = vi.fn();
    await middlewares[0]?.(
      {
        method: 'GET',
        url: REPLAY_INSPECT_WORK_ROUTE,
        headers: {},
        async *[Symbol.asyncIterator]() {},
      } as unknown as IncomingMessage,
      {
        get statusCode() {
          return statusCode;
        },
        set statusCode(value: number) {
          statusCode = value;
        },
        setHeader: (name: string, value: string) => headers.set(name, value),
        end: (chunk?: string) => {
          endedBody = chunk ?? '';
        },
      } as unknown as ServerResponse,
      next,
    );
    expect(next).not.toHaveBeenCalled();
    expect(statusCode).toBe(405);
    expect(headers.get('Allow')).toBe('POST');
    expect(JSON.parse(endedBody)).toMatchObject({ error: 'method-not-allowed' });
  });
});
