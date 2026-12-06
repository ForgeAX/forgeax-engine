import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createPreviewArtifactManifest,
  createToolRuntime,
  type ToolExecutionContext,
} from '@forgeax/engine-tool-runtime';
import { describe, expect, it } from 'vitest';
import { createUnifiedCommandContributions } from '../unified-contributions.js';

const manifest = createPreviewArtifactManifest({
  schemaVersion: '2.0.0',
  identity: {
    runId: 'run',
    snapshotDigest: 'sha256:s',
    subjectDigest: 'sha256:subject',
    presentationDigest: 'sha256:presentation',
    frameId: 0,
    captureId: 'capture',
  },
  artifacts: [
    {
      owner: 'rhi',
      kind: 'rhi-tape',
      role: 'rhi-tape',
      uri: 'file:///tape',
      digest: 'sha256:t',
      byteLength: 1,
      mediaType: 'application/json',
      derivedFrom: [],
    },
    {
      owner: 'visual',
      kind: 'png',
      role: 'capture',
      uri: 'file:///frame',
      digest: 'sha256:p',
      byteLength: 1,
      mediaType: 'image/png',
      derivedFrom: ['sha256:t'],
    },
    {
      owner: 'profiler',
      kind: 'profile-capture',
      role: 'profile-capture',
      uri: 'file:///profile',
      digest: 'sha256:c',
      byteLength: 1,
      mediaType: 'application/json',
      derivedFrom: [],
    },
  ],
});

describe('DevKit tool coverage contracts', () => {
  it('validates preview.analyze against retained manifest artifacts', async () => {
    const root = await mkdtemp(join(tmpdir(), 'forgeax-preview-analyze-'));
    try {
      const manifestPath = join(root, 'manifest.json');
      await writeFile(manifestPath, JSON.stringify(manifest), 'utf8');
      const analyze = createUnifiedCommandContributions(root).find(
        (tool) => tool.descriptor.id === 'preview.analyze',
      );
      if (analyze === undefined) throw new Error('preview.analyze contribution missing');
      const runtime = createToolRuntime([analyze]);
      expect(await runtime.run(analyze, { artifact: manifestPath }).terminal).toMatchObject({
        outcome: 'succeeded',
        result: { runId: 'run', captureId: 'capture' },
      });
      expect(await runtime.run(analyze, {}).terminal).toMatchObject({
        outcome: 'failed',
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('validates project.build and asset.plugin.create schemas and error handling', {
    timeout: 30_000,
  }, async () => {
    const contributions = createUnifiedCommandContributions();
    const buildTool = contributions.find((tool) => tool.descriptor.id === 'project.build');
    const pluginCreateTool = contributions.find(
      (tool) => tool.descriptor.id === 'asset.plugin.create',
    );
    if (buildTool === undefined || pluginCreateTool === undefined)
      throw new Error('Missing expected unified contributions');

    expect(buildTool.descriptor.argsSchema.parse(null)).toMatchObject({ ok: false });
    expect(buildTool.descriptor.argsSchema.parse({ sourcemap: 'hidden' })).toMatchObject({
      ok: true,
      value: { sourcemap: 'hidden' },
    });
    expect(buildTool.descriptor.argsSchema.parse({ sourcemap: true })).toMatchObject({
      ok: false,
    });
    expect(pluginCreateTool.descriptor.argsSchema.parse(null)).toMatchObject({ ok: false });

    await expect(
      buildTool.execute({ root: '/missing-project' }, {} as ToolExecutionContext),
    ).resolves.toMatchObject({ ok: false });
    await expect(
      pluginCreateTool.execute({ path: '', module: '' }, {} as ToolExecutionContext),
    ).resolves.toMatchObject({ ok: false });
  });
});
