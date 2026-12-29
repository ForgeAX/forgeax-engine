import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ENGINE_WORKSPACE_TOOL_SOURCE } from '@forgeax/engine-app/workspace';
import { createBackendHost } from '@forgeax/engine-devkit/host/backend';
import type { ToolApi } from '@forgeax/engine-tool-runtime';
import { sha256 } from '@forgeax/engine-types';
import { afterEach, describe, expect, it, vi } from 'vitest';

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=',
  'base64',
);

const live = vi.hoisted(() => ({
  startLiveDev: vi.fn(),
  liveDevStatus: vi.fn(),
  liveDevControl: vi.fn(),
}));
vi.mock('../live-dev.js', () => live);

import { createOperationHistoryStore } from '../operation-history.js';
import { devKitWorkspacePlugin } from '../workspace-plugin.js';

const tempDirs: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  live.liveDevControl.mockReset();
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }).catch(() => {})),
  );
});

describe('Item 5: engine.run.capture Operation History deduplication and persistable artifacts', () => {
  it('writes exactly one history entry with one available PNG artifact and preserves value.report', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'forgeax-r25-m2-capture-hist-'));
    tempDirs.push(dir);
    const projectRoot = join(dir, 'project');
    await mkdir(projectRoot, { recursive: true });
    vi.stubEnv('FORGEAX_HISTORY_DIR', join(dir, 'history'));

    const pngPath = join(projectRoot, 'run-capture.png');
    const reportPath = join(projectRoot, 'run-capture.report.json');
    const reportBytes = JSON.stringify({ ok: true, consoleErrors: [], pageErrors: [] });
    await writeFile(pngPath, PNG_1X1);
    await writeFile(reportPath, reportBytes, 'utf8');

    const pngDigest = `sha256:${sha256(PNG_1X1)}`;
    const reportDigest = `sha256:${sha256(reportBytes)}`;
    const reportArtifact = {
      kind: 'tool-result' as const,
      uri: reportPath,
      mediaType: 'application/json',
      digest: reportDigest,
    };

    live.liveDevControl.mockResolvedValueOnce({
      ok: true,
      artifacts: [
        { kind: 'png', uri: pngPath, mediaType: 'image/png', digest: pngDigest },
        reportArtifact,
      ],
      value: {
        revision: 'rev-1',
        runId: 'run-1',
        screenshot: { kind: 'screenshot', uri: pngPath, mediaType: 'image/png', digest: pngDigest },
        report: reportArtifact,
        pixels: { width: 1, height: 1, rendered: true },
      },
    });

    const backend = await createBackendHost({});
    const fiber = backend.context.plugin(devKitWorkspacePlugin, {
      hostBinding: { backend },
      provider: {
        openProject: ({ root }) => ({
          project: { id: 'p1', root },
          status: { phase: 'preparing', sessionId: 's1', generation: 1 },
          subscribeStatus: () => () => {},
        }),
        closeProject() {},
        listAssets: () => [],
        openPreview() {
          throw new Error('unused');
        },
      },
    });

    try {
      await fiber.await();
      const api = backend.context.get('toolApi') as ToolApi;
      const history = await createOperationHistoryStore(projectRoot);

      // Mirrors CLI fast-path / ToolClient execution against resident backend tool.
      const terminal = await history.track(
        'engine.run.capture',
        { root: projectRoot },
        () =>
          api.run(
            'engine.run.capture',
            { root: projectRoot },
            {
              sourceId: ENGINE_WORKSPACE_TOOL_SOURCE,
              caller: {
                kind: 'cli',
                sourceId: 'devkit-backend-client',
                connectionId: 'cli-conn-1',
              },
            },
          ).terminal,
      );
      expect(terminal.outcome).toBe('succeeded');

      const listed = await history.list();
      expect(listed.items).toHaveLength(1);
      const top = listed.items[0];
      if (!top) throw new Error('expected recorded capture history entry');
      expect(top.operation).toBe('engine.run.capture');
      expect(top.artifactCount).toBe(1);
      expect(top.imageCount).toBe(1);

      const entry = await history.get(top.id);
      expect(entry.artifacts).toHaveLength(1);
      expect(entry.artifacts[0]).toMatchObject({
        kind: 'png',
        mediaType: 'image/png',
        digest: pngDigest,
        available: true,
      });
      // JSON receipt remains accessible on the structured result payload without an unavailable artifact entry.
      expect((entry.result as { report?: unknown })?.report).toEqual(reportArtifact);

      const readPng = await history.readArtifact(top.id, 0);
      expect(Buffer.from(readPng.data, 'base64').equals(PNG_1X1)).toBe(true);
    } finally {
      await fiber.dispose();
      await backend.dispose();
    }
  });
});
