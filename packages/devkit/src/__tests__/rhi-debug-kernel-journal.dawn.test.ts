import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { World } from '@forgeax/engine-ecs';
import { Camera, perspective } from '@forgeax/engine-render';
import { isKernelJournal } from '@forgeax/engine-render-kernel';
import { createRawTapeProvider, RHITAPE_MIME } from '@forgeax/engine-rhi-debug/vite';
import { createKernelCompatRenderer } from '@forgeax/engine-runtime';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { buildEngineShaderTemplateManifest } from '@forgeax/engine-vite-plugin-shader';
import { describe, expect, it } from 'vitest';
import { drawReadyFrame } from '../../../../scripts/test/ready-render-frame.mjs';
import { runCliRhiDebugOperation } from '../rhi-debug/cli-context';

const SKIP_DAWN = process.env.FORGEAX_SKIP_DAWN === '1';

describe.skipIf(SKIP_DAWN)('forgeax rhi on a kernel journal', () => {
  it('summarizes the last frame of a journal by re-executing it on Dawn', {
    timeout: 180_000,
  }, async () => {
    const manifestUrl = URL.createObjectURL(
      new Blob([JSON.stringify(await buildEngineShaderTemplateManifest())], {
        type: 'application/json',
      }),
    );
    const created = await createKernelCompatRenderer(null, {
      width: 64,
      height: 64,
      kernelJournalBudgetBytes: 32 << 20,
      bundler: { shaderManifestUrl: manifestUrl },
    });
    if (!created.ok) throw created.error;
    const host = created.value;
    (await host.initialization).unwrap();
    const dir = await mkdtemp(join(tmpdir(), 'forgeax-kernel-journal-'));
    try {
      const world = new World();
      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 4] } },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 4, aspect: 1, near: 0.1, far: 20 }),
              clearColor: [0.25, 0.5, 0.75, 1],
            },
          },
        )
        .unwrap();
      const attached = host.renderer.attach(world);
      if (!attached.ok) throw attached.error;
      const lease = attached.value;
      for (let frame = 0; frame < 3; frame++) {
        world.update(1 / 60).unwrap();
        propagateTransforms(world).unwrap();
        await drawReadyFrame(host.renderer, { source: lease }, []);
      }
      const journal = host.kernelRenderer.captureKernelJournal?.();
      if (journal?.ok !== true) throw new Error(journal?.reason ?? 'no journal');
      expect(isKernelJournal(journal.bytes)).toBe(true);
      lease.dispose();

      const provider = createRawTapeProvider({ rootDir: dir });
      const truncated = await provider.accept({
        runId: 'truncated-journal',
        contentType: RHITAPE_MIME,
        bytes: journal.bytes.subarray(0, journal.bytes.byteLength - 5),
      });
      expect(truncated).toMatchObject({ ok: false, error: { code: 'capture-tape-invalid' } });

      const uploaded = await provider.accept({
        runId: 'webgl2-journal',
        contentType: RHITAPE_MIME,
        bytes: journal.bytes,
      });
      expect(uploaded.ok, uploaded.ok ? undefined : JSON.stringify(uploaded.error)).toBe(true);
      if (!uploaded.ok) return;

      const summary = await runCliRhiDebugOperation('rhi.summary', {
        artifact: uploaded.value.path,
        digest: uploaded.value.digest,
      });
      expect(summary.ok, summary.ok ? undefined : JSON.stringify(summary.error)).toBe(true);
      if (!summary.ok) return;
      expect(JSON.stringify(summary.value)).toContain('pass');

      const directPath = join(dir, 'frame.fxkj');
      await writeFile(directPath, journal.bytes);
      const directSummary = await runCliRhiDebugOperation('rhi.summary', { artifact: directPath });
      expect(directSummary.ok).toBe(true);
    } finally {
      await host.renderer.dispose();
      URL.revokeObjectURL(manifestUrl);
      await rm(dir, { recursive: true, force: true });
    }
  });
});
