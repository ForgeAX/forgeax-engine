import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOperationHistoryStore } from '../operation-history.js';

const cleanup: string[] = [];
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'forgeax-history-'));
  cleanup.push(root);
  return { root, directory: join(root, 'data') };
}
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});
describe('Engine command history', () => {
  it('uses the writable XDG data directory and lets an explicit history root override it', async () => {
    const options = await fixture();
    const xdg = join(options.root, 'xdg');
    vi.stubEnv('FORGEAX_HISTORY_DIR', undefined);
    vi.stubEnv('XDG_DATA_HOME', xdg);
    const store = await createOperationHistoryStore(options.root);
    await store.track('project.check', {}, async () => ({
      outcome: 'succeeded',
      result: {},
      artifacts: [],
    }));
    const directory = join(
      xdg,
      'ForgeaX',
      'operations',
      createHash('sha256').update(store.root).digest('hex'),
    );
    const record = (await store.list()).items[0];
    if (!record) throw new Error('Missing XDG history record');
    expect(await readFile(join(directory, record.id, 'record.json'), 'utf8')).toContain(
      'project.check',
    );
    vi.stubEnv('FORGEAX_HISTORY_DIR', options.directory);
    const override = await createOperationHistoryStore(options.root);
    expect((await override.list()).items).toEqual([]);
  });

  it('reports an unwritable history directory before executing the operation', async () => {
    const options = await fixture();
    await writeFile(options.directory, 'not a directory');
    const store = await createOperationHistoryStore(options.root, options.directory);
    const execute = vi.fn();
    await expect(store.track('project.check', {}, execute)).rejects.toMatchObject({
      code: 'operation-history-write-failed',
      detail: { directory: options.directory },
    });
    expect(execute).not.toHaveBeenCalled();
  });
  it('never exposes an incompletely published record to concurrent readers', async () => {
    const options = await fixture();
    const store = await createOperationHistoryStore(options.root, options.directory);
    let finished = false;
    const writes = Promise.all(
      Array.from({ length: 24 }, () =>
        store.track('project.check', {}, async () => ({
          outcome: 'succeeded',
          result: {},
          artifacts: [],
        })),
      ),
    ).finally(() => {
      finished = true;
    });
    while (!finished) await store.list({ limit: 100 });
    await writes;
    expect((await store.list({ limit: 100 })).items).toHaveLength(24);
  });
  it('persists the accepted operation and terminal without a View or running game', async () => {
    const options = await fixture();
    const store = await createOperationHistoryStore(options.root, options.directory);
    let release!: () => void;
    let acknowledge!: () => void;
    const started = new Promise<void>((resolve) => {
      acknowledge = resolve;
    });
    const pending = store.track(
      'asset.mesh.preview',
      {
        guid: 'mesh-guid',
        token: 'secret',
        url: 'http://localhost/?forgeaxWorkspaceToken=secret&asset=mesh-guid',
      },
      async () => {
        await new Promise<void>((resolve) => {
          release = resolve;
          acknowledge();
        });
        return { outcome: 'succeeded' as const, result: { mesh: 'mesh-guid' }, artifacts: [] };
      },
    );
    await started;
    const live = await store.list({ limit: 10 });
    expect(live.items).toHaveLength(1);
    expect(live.items[0]?.state).toBe('running');
    const first = live.items[0];
    if (!first) throw new Error('Missing accepted history record');
    release();
    await pending;
    const reopened = await createOperationHistoryStore(options.root, options.directory);
    const item = await reopened.get(first.id);
    expect(item.state).toBe('succeeded');
    expect(item.args).toEqual({
      guid: 'mesh-guid',
      token: '[redacted]',
      url: 'http://localhost/?forgeaxWorkspaceToken=[redacted]&asset=mesh-guid',
    });
    expect(item.result).toEqual({ mesh: 'mesh-guid' });
    expect(item.durationMs).toBeGreaterThanOrEqual(0);
  });
  it('keeps captured bytes after the original output is replaced or removed', async () => {
    const options = await fixture();
    const store = await createOperationHistoryStore(options.root, options.directory);
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aMZkAAAAASUVORK5CYII=',
      'base64',
    );
    const output = join(options.root, 'capture.png');
    await writeFile(output, png);
    const artifact = {
      kind: 'png' as const,
      uri: output,
      mediaType: 'image/png',
      digest: `sha256:${createHash('sha256').update(png).digest('hex')}`,
    };
    await store.track('asset.preview', { guid: 'mesh-guid' }, async () => ({
      outcome: 'failed',
      failure: {
        code: 'tool-run-cancelled',
        expected: 'active run',
        hint: 'retry',
        detail: { reason: 'cancelled' },
      },
      artifacts: [artifact],
    }));
    await rm(output);
    const [item] = (await store.list({})).items;
    if (!item) throw new Error('Missing capture history record');
    expect(item?.state).toBe('failed');
    expect((await store.get(item.id)).artifacts[0]?.available).toBe(true);
    expect((await store.readArtifact(item.id, 0)).data).toBe(png.toString('base64'));
    await expect(store.readArtifact('../capture', 0)).rejects.toThrow();
    await expect(store.readArtifact(item.id, 1)).rejects.toThrow();
    expect(await readFile(join(options.directory, item.id, 'artifacts', '0.png'))).toEqual(png);
  });
  it('paginates concurrent invocations without changing original outcomes', async () => {
    const options = await fixture();
    const first = await createOperationHistoryStore(options.root, options.directory);
    const second = await createOperationHistoryStore(options.root, options.directory);
    const terminal = { outcome: 'succeeded' as const, result: { ok: true }, artifacts: [] };
    await Promise.all(
      Array.from({ length: 9 }, (_, index) =>
        (index % 2 ? first : second).track('project.check', { index }, async () => terminal),
      ),
    );
    const page = await first.list({ limit: 4 });
    if (!page.nextCursor) throw new Error('Missing history continuation');
    const next = await second.list({ limit: 4, before: page.nextCursor });
    expect(page.items).toHaveLength(4);
    expect(next.items).toHaveLength(4);
    expect(new Set([...page.items, ...next.items].map((item) => item.id)).size).toBe(8);
    await expect(first.list({ limit: 1001 })).rejects.toThrow();
    const alias = join(options.root, 'alias');
    await symlink(options.root, alias);
    expect((await createOperationHistoryStore(alias, options.directory)).root).toBe(first.root);
  });

  it('persists view.workspace.preview.capture PNG as a durable history artifact and returns compact metadata by default', async () => {
    const options = await fixture();
    const store = await createOperationHistoryStore(options.root, options.directory);
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aMZkAAAAASUVORK5CYII=',
      'base64',
    );
    const dataUrl = `data:image/png;base64,${png.toString('base64')}`;
    const expectedDigest = `sha256:${createHash('sha256').update(png).digest('hex')}`;

    const compactTerminal = await store.track(
      'view.workspace.preview.capture',
      { targetId: 'target-1', targetGeneration: 1 },
      async () => ({
        outcome: 'succeeded' as const,
        result: {
          targetId: 'target-1',
          worldId: 'world-1',
          frameId: 12,
          width: 1576,
          height: 1584,
          png: dataUrl,
        },
        artifacts: [],
      }),
    );

    expect(compactTerminal.outcome).toBe('succeeded');
    if (compactTerminal.outcome !== 'succeeded') return;
    const compactResult = compactTerminal.result as Record<string, unknown>;
    expect('png' in compactResult).toBe(false);
    expect(compactResult.pngOmitted).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(compactResult), 'utf8')).toBeLessThan(2048);
    expect(compactResult.artifact).toMatchObject({
      index: 0,
      mediaType: 'image/png',
      digest: expectedDigest,
      byteLength: png.byteLength,
      width: 1576,
      height: 1584,
    });
    expect(compactTerminal.artifacts).toHaveLength(1);

    const listed = await store.list({ limit: 10 });
    expect(listed.items[0]?.artifactCount).toBe(1);
    expect(listed.items[0]?.imageCount).toBe(1);
    const id = listed.items[0]?.id;
    if (!id) throw new Error('Expected recorded preview capture entry');
    const readBack = await store.readArtifact(id, 0);
    expect(readBack.mediaType).toBe('image/png');
    expect(readBack.digest).toBe(expectedDigest);
    expect(Buffer.from(readBack.data, 'base64').equals(png)).toBe(true);

    // Explicit output writes the PNG to disk and explicit includeImage preserves inline base64.
    const outputFile = join(options.root, 'shots', 'preview.png');
    const fullTerminal = await store.track(
      'view.workspace.preview.capture',
      { targetId: 'target-1', includeImage: true, output: outputFile },
      async () => ({
        outcome: 'succeeded' as const,
        result: {
          targetId: 'target-1',
          worldId: 'world-1',
          frameId: 13,
          width: 640,
          height: 360,
          png: dataUrl,
        },
        artifacts: [],
      }),
    );
    expect(fullTerminal.outcome).toBe('succeeded');
    if (fullTerminal.outcome !== 'succeeded') return;
    const fullResult = fullTerminal.result as Record<string, unknown>;
    expect(fullResult.png).toBe(dataUrl);
    expect(fullResult.artifact).toMatchObject({
      uri: outputFile,
      outputPath: outputFile,
      byteLength: png.byteLength,
      width: 640,
      height: 360,
    });
    expect((await readFile(outputFile)).equals(png)).toBe(true);
  });
});
