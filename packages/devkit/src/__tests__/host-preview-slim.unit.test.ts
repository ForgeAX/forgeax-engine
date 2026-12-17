import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { InlineConfig } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vitest';

const runBrowserResourcePreviewHost = vi.hoisted(() => vi.fn());
const publishPreviewArtifacts = vi.hoisted(() => vi.fn());

vi.mock('../tools/browser-host.js', () => ({
  publishPreviewArtifacts,
  runBrowserResourcePreviewHost,
}));

import { createViteConfig } from '../host.js';
import { readProjectFacts } from '../project.js';
import { runNativePreviewTool } from '../tools/native-preview.js';
import { nativePreviewTools } from '../tools/preview-catalog.js';
import { generatedPlayerQueries } from './generated-player-queries.js';

const tempDirs: string[] = [];

async function closeViteConfig(config: InlineConfig | undefined): Promise<void> {
  if (!config?.plugins) return;
  for (const plugin of config.plugins.flat()) {
    if (
      plugin &&
      typeof plugin === 'object' &&
      'closeBundle' in plugin &&
      typeof plugin.closeBundle === 'function'
    )
      await plugin.closeBundle.call({} as never);
  }
}

async function createMinimalProject(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'forgeax-host-preview-slim-'));
  tempDirs.push(root);
  await mkdir(join(root, 'assets'), { recursive: true });
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ name: 'host-preview-slim-fixture', private: true, type: 'module' }),
  );
  await writeFile(
    join(root, 'forge.json'),
    JSON.stringify({
      id: 'host-preview-slim-fixture',
      name: 'Host Preview Slim Fixture',
      schemaVersion: '3.0.0',
      roots: {},
    }),
  );
  return root;
}

afterEach(async () => {
  runBrowserResourcePreviewHost.mockReset();
  publishPreviewArtifacts.mockReset();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('slimmed host and preview boundary', () => {
  it('omits dev/preview/workspace runtime modules from release builds while preserving them for serve and resource-bootstrap', async () => {
    const root = await createMinimalProject();
    const configs: InlineConfig[] = [];
    try {
      const facts = await readProjectFacts(root);
      expect(facts.ok).toBe(true);
      if (!facts.ok) return;

      const releaseBuild = await createViteConfig(facts.value, 'build');
      configs.push(releaseBuild);
      const releaseMain = await readFile(join(releaseBuild.root ?? '', 'main.ts'), 'utf8');
      expect(() => generatedPlayerQueries(releaseMain)).not.toThrow();
      expect(releaseMain).toContain('async function prepareProject(app)');
      for (const devOnlySymbol of [
        'prepareResourcePreview',
        'previewOwnerFacts',
        'engineWorkspaceBrowserPlugin',
        'createToolPreviewHost',
        'replayToolPreviewCapture',
        'physicsComponentsPlugin',
      ]) {
        expect(releaseMain).not.toContain(devOnlySymbol);
      }

      const devServe = await createViteConfig(facts.value, 'serve');
      configs.push(devServe);
      const serveMain = await readFile(join(devServe.root ?? '', 'main.ts'), 'utf8');
      expect(serveMain).toContain('prepareResourcePreview');
      expect(serveMain).toContain('previewOwnerFacts');
      expect(serveMain).toContain('engineWorkspaceBrowserPlugin');
      expect(serveMain).toContain('createToolPreviewHost');

      const resourceBootstrap = await createViteConfig(facts.value, 'build', '/', {
        bootstrapRoot: 'resource-bootstrap',
      });
      configs.push(resourceBootstrap);
      const resourceMain = await readFile(join(resourceBootstrap.root ?? '', 'main.ts'), 'utf8');
      expect(resourceMain).toContain('prepareResourcePreview');
      expect(resourceMain).toContain('previewOwnerFacts');
    } finally {
      for (const config of configs) await closeViteConfig(config);
    }
  }, 60_000);

  it('executes native preview contributions directly through ToolRuntime and enforces required evidence', async () => {
    const guid = '019fb7ce-3200-7000-8000-0000000000aa';
    const material = {
      kind: 'material',
      digest: 'sha256:material-subject',
      passes: [{ name: 'forward', program: { module: 'forgeax::standard' } }],
      bindingsDigest: 'sha256:bindings',
      closureDigest: 'sha256:closure',
    };
    const artifacts = [
      {
        kind: 'rhi-tape' as const,
        digest: `sha256:${'1'.repeat(64)}`,
        uri: 'preview/tape.json',
        sizeBytes: 16,
      },
      {
        kind: 'png' as const,
        digest: `sha256:${'2'.repeat(64)}`,
        uri: 'preview/replay.png',
        sizeBytes: 16,
      },
      {
        kind: 'profile-capture' as const,
        digest: `sha256:${'3'.repeat(64)}`,
        uri: 'preview/profile.json',
        sizeBytes: 16,
      },
    ];
    runBrowserResourcePreviewHost.mockResolvedValue({
      ok: true,
      value: {
        actualCarrier: 'headless-private',
        artifacts,
        drawCalls: 4,
        nonBlackPixels: 1024,
        png: { uri: 'preview/replay.png', width: 64, height: 64 },
        resource: {
          guid,
          kind: 'material',
          asset: material,
          ownerFacts: {
            subjectDigest: 'sha256:material-subject',
            program: 'forgeax::standard',
            pass: 'forward',
            bindingsDigest: 'sha256:bindings',
            closureDigest: 'sha256:closure',
          },
          observation: {
            subjectDigest: 'sha256:material-subject',
            program: 'forgeax::standard',
            pass: 'forward',
            bindingsDigest: 'sha256:bindings',
            closureDigest: 'sha256:closure',
          },
        },
        trace: { events: ['renderer-created', 'world-updated'] },
      },
    });
    publishPreviewArtifacts.mockResolvedValue({
      artifacts,
      png: { uri: 'preview/replay.png', width: 64, height: 64 },
      manifest: {
        artifacts: [
          {
            role: 'report',
            kind: 'json',
            mediaType: 'application/vnd.forgeax.resource-preview+json',
            uri: 'preview/report.json',
            digest: `sha256:${'4'.repeat(64)}`,
            sizeBytes: 64,
            derivedFrom: [],
          },
        ],
      },
    });
    const materialTool = nativePreviewTools.find(
      (t) => t.descriptor.id === 'asset.material.preview',
    );
    expect(materialTool).toBeDefined();
    if (!materialTool) return;

    const terminal = await runNativePreviewTool(
      materialTool,
      { guid, size: 64 },
      {},
      '/tmp/forgeax-direct-preview-runtime',
    );
    expect(terminal).toMatchObject({
      outcome: 'succeeded',
      result: {
        subject: { kind: 'material', guid, digest: 'sha256:material-subject' },
        oracle: { status: 'passed' },
        actualCarrier: 'headless-private',
      },
    });

    runBrowserResourcePreviewHost.mockResolvedValueOnce({
      ok: true,
      value: {
        actualCarrier: 'headless-private',
        artifacts: [artifacts[0]],
        drawCalls: 4,
        nonBlackPixels: 1024,
        png: { uri: 'preview/replay.png', width: 64, height: 64 },
        resource: {
          guid,
          kind: 'material',
          asset: material,
          ownerFacts: {
            subjectDigest: 'sha256:material-subject',
            program: 'forgeax::standard',
            pass: 'forward',
            bindingsDigest: 'sha256:bindings',
            closureDigest: 'sha256:closure',
          },
          observation: {
            subjectDigest: 'sha256:material-subject',
            program: 'forgeax::standard',
            pass: 'forward',
            bindingsDigest: 'sha256:bindings',
            closureDigest: 'sha256:closure',
          },
        },
        trace: { events: ['renderer-created', 'world-updated'] },
      },
    });
    const incomplete = await runNativePreviewTool(
      materialTool,
      { guid, size: 64 },
      {},
      '/tmp/forgeax-direct-preview-runtime',
    );
    expect(incomplete).toMatchObject({
      outcome: 'failed',
      failure: { code: 'tool-artifact-incomplete' },
    });
  });
});
