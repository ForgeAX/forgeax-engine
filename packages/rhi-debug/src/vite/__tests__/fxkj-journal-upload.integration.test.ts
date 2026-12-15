import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { uploadTape } from '../../browser';
import { createKernelJournalRecorder } from '../../index';
import { createRawTapeProvider, RHITAPE_MIME, vitePluginRhiDebug } from '../index';

const FXKJ_MAGIC = 0x4a4b5846;

function encodeSampleFxkjJournal(
  options: {
    readonly version?: number;
    readonly unknownTag?: number;
    readonly invalidStagedFlag?: number;
    readonly trailingBytes?: number;
  } = {},
): Uint8Array {
  const formatBytes = new TextEncoder().encode('rgba8unorm');
  const call0Name = new TextEncoder().encode('commit_scene_delta_len');
  const call1Name = new TextEncoder().encode('submit_frame_words');
  const strArg = new TextEncoder().encode('main');
  const u32Bytes = new Uint8Array([1, 0, 0, 0, 2, 0, 0, 0]);
  const stagedDelta = new Uint8Array([10, 20, 30, 40]);
  const stagedCmd = new Uint8Array([7, 0, 0, 0, 8, 0, 0, 0]);
  const out: number[] = [];
  const pushU8 = (v: number) => out.push(v & 0xff);
  const pushU32 = (v: number) => {
    const b = new ArrayBuffer(4);
    new DataView(b).setUint32(0, v >>> 0, true);
    out.push(...new Uint8Array(b));
  };
  const pushF64 = (v: number) => {
    const b = new ArrayBuffer(8);
    new DataView(b).setFloat64(0, v, true);
    out.push(...new Uint8Array(b));
  };
  const pushBlob = (bytes: Uint8Array) => {
    pushU32(bytes.byteLength);
    out.push(...bytes);
  };

  pushU32(FXKJ_MAGIC);
  pushU32(options.version ?? 1);
  pushU32(128);
  pushU32(96);
  pushBlob(formatBytes);
  pushU32(2); // 2 calls

  // Call 0: number, null, booleans, string, string[] + staged bytes
  pushBlob(call0Name);
  pushU8(6);
  pushU8(1);
  pushF64(4);
  pushU8(0);
  pushU8(2);
  pushU8(3);
  pushU8(4);
  pushBlob(strArg);
  pushU8(8);
  pushU32(1);
  pushBlob(strArg);
  pushU8(1);
  pushBlob(stagedDelta);

  // Call 1: u32 typed array + optional unknown tag / staged flag
  pushBlob(call1Name);
  if (options.unknownTag !== undefined) {
    pushU8(1);
    pushU8(options.unknownTag);
  } else {
    pushU8(2);
    pushU8(1);
    pushF64(2);
    pushU8(6); // u32 array
    pushBlob(u32Bytes);
  }
  if (options.invalidStagedFlag !== undefined) {
    pushU8(options.invalidStagedFlag);
  } else {
    pushU8(1);
    pushBlob(stagedCmd);
  }

  for (let i = 0; i < (options.trailingBytes ?? 0); i++) pushU8(0xaa);
  return new Uint8Array(out);
}

const sha256 = (bytes: Uint8Array) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

describe('FXKJ kernel journal upload via @forgeax/engine-rhi-debug/vite', () => {
  let rootDir: string;

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), 'forgeax-fxkj-upload-'));
  });

  afterEach(async () => {
    await rm(rootDir, { recursive: true, force: true });
  });

  it('accepts a valid FXKJ kernel journal via raw POST and chunked uploadTape HTTP flow', async () => {
    const journalBytes = encodeSampleFxkjJournal();
    const provider = createRawTapeProvider({ rootDir });

    const direct = await provider.accept({
      runId: 'fxkj-direct',
      contentType: RHITAPE_MIME,
      bytes: journalBytes,
    });
    expect(direct).toEqual({
      ok: true,
      value: {
        kind: 'rhi-tape',
        digest: sha256(journalBytes),
        path: join(rootDir, '.forgeax-debug', 'fxkj-direct', 'frame.rhitape'),
        bytes: journalBytes.byteLength,
      },
    });
    if (!direct.ok) return;
    expect(new Uint8Array(await readFile(direct.value.path))).toEqual(journalBytes);

    // End-to-end createKernelJournalRecorder -> uploadTape over live HTTP middleware
    let middleware!: (req: unknown, res: unknown, next: () => void) => Promise<void>;
    const plugin = vitePluginRhiDebug({ rootDir });
    if (typeof plugin.configureServer !== 'function') throw new Error('missing configureServer');
    plugin.configureServer.call(
      undefined as never,
      {
        middlewares: {
          use: (fn: typeof middleware) => {
            middleware = fn;
          },
        },
      } as never,
    );
    const server = createServer((req, res) => {
      void middleware(req, res, () => {
        res.statusCode = 404;
        res.end();
      });
    });
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    try {
      const addr = server.address();
      if (addr === null || typeof addr === 'string') throw new Error('no port');
      const recorder = createKernelJournalRecorder(() => ({ ok: true, bytes: journalBytes }));
      const pending = recorder.captureFrame();
      (await recorder.frameBoundary()).unwrap();
      (await recorder.frameBoundary()).unwrap();
      const captured = (await pending).unwrap();
      const uploaded = await uploadTape(captured, {
        endpoint: `http://127.0.0.1:${addr.port}/__forgeax-debug/tape`,
        runId: 'fxkj-chunked',
        chunkBytes: 32,
      });
      expect(uploaded.ok).toBe(true);
      if (!uploaded.ok) return;
      expect(uploaded.value).toMatchObject({
        kind: 'rhi-tape',
        digest: sha256(journalBytes),
        path: join(rootDir, '.forgeax-debug', 'fxkj-chunked', 'frame.rhitape'),
        bytes: journalBytes.byteLength,
      });
      expect(new Uint8Array(await readFile(uploaded.value.path ?? ''))).toEqual(journalBytes);
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });

  it('rejects truncated, wrong-version, malformed-tag, and trailing-garbage FXKJ payloads', async () => {
    const valid = encodeSampleFxkjJournal();
    const provider = createRawTapeProvider({ rootDir });
    const badCases: readonly [string, Uint8Array][] = [
      ['truncated-header', valid.subarray(0, 6)],
      ['truncated-body', valid.subarray(0, valid.byteLength - 3)],
      ['bad-version', encodeSampleFxkjJournal({ version: 2 })],
      ['unknown-tag', encodeSampleFxkjJournal({ unknownTag: 99 })],
      ['bad-staged-flag', encodeSampleFxkjJournal({ invalidStagedFlag: 2 })],
      ['trailing-bytes', encodeSampleFxkjJournal({ trailingBytes: 4 })],
    ];
    for (const [runId, bytes] of badCases) {
      const result = await provider.accept({ runId, contentType: RHITAPE_MIME, bytes });
      expect(result, runId).toMatchObject({
        ok: false,
        error: { code: 'capture-tape-invalid' },
      });
      await expect(
        readFile(join(rootDir, '.forgeax-debug', runId, 'frame.rhitape')),
      ).rejects.toThrow();
    }
  });
});
