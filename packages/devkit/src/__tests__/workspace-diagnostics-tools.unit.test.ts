import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolExecutionContext } from '@forgeax/engine-tool-runtime';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MODULARITY_MRI_SCHEMA_VERSION, type ModularityMriReport } from '../analyze/types.js';

const liveDevMocks = vi.hoisted(() => ({
  status: vi.fn(),
  control: vi.fn(),
}));

vi.mock('../live-dev.js', () => ({
  liveDevStatus: liveDevMocks.status,
  liveDevControl: liveDevMocks.control,
}));

import { createWorkspaceDiagnosticsTools } from '../workspace-diagnostics-tools.js';

const cleanup: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  liveDevMocks.status.mockReset();
  liveDevMocks.control.mockReset();
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

function fakeContext(): ToolExecutionContext {
  return {
    caller: { clientId: 'view-test' },
    signal: new AbortController().signal,
  } as unknown as ToolExecutionContext;
}

function requireTool(host: ReturnType<typeof createWorkspaceDiagnosticsTools>, id: string) {
  const tool = host.tools.find((t) => t.descriptor.id === id);
  if (tool === undefined) throw new Error(`Missing diagnostics tool: ${id}`);
  return tool;
}

describe('workspace diagnostics tools', () => {
  it('returns diagnostics-project-required when no project is open', async () => {
    const host = createWorkspaceDiagnosticsTools(() => undefined);
    cleanup.push(() => host.dispose());
    const statusTool = requireTool(host, 'engine.diagnostics.status');
    const result = await statusTool.execute({}, fakeContext());
    expect(result).toMatchObject({
      ok: false,
      error: { code: 'diagnostics-project-required' },
    });
  });

  it('reports live readiness and exact start commands for status', async () => {
    const host = createWorkspaceDiagnosticsTools(() => '/tmp/my-game');
    cleanup.push(() => host.dispose());
    liveDevMocks.status.mockResolvedValue({
      ok: true,
      value: { phase: 'ready', rhiCapture: true, frameId: 42 },
    });
    const statusTool = requireTool(host, 'engine.diagnostics.status');
    const result = await statusTool.execute({}, fakeContext());
    expect(result).toMatchObject({
      ok: true,
      value: {
        root: '/tmp/my-game',
        phase: 'ready',
        rhiCapture: true,
        frameId: 42,
        canCaptureProfile: true,
        canCaptureRhi: true,
        startRhiCommand: 'forgeax dev start --root "/tmp/my-game" --rhi-capture true',
      },
    });
  });

  it('streams captured .rhitape over loopback HTTP and propagates startCommand when dev is stopped', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'forgeax-diag-tools-'));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const tapePath = join(dir, 'frame.rhitape');
    const tapePayload = new Uint8Array([0x52, 0x48, 0x49, 0x54, 0x41, 0x50, 0x45, 0x37]);
    await writeFile(tapePath, tapePayload);

    const host = createWorkspaceDiagnosticsTools(() => dir);
    cleanup.push(() => host.dispose());
    const rhiTool = requireTool(host, 'engine.diagnostics.rhi.capture');

    liveDevMocks.control.mockResolvedValueOnce({
      ok: false,
      error: {
        code: 'live-not-running',
        hint: 'Start dev with --rhi-capture true.',
        detail: { operation: 'rhi/capture' },
      },
    });
    const stopped = await rhiTool.execute({}, fakeContext());
    expect(stopped).toMatchObject({
      ok: false,
      error: {
        code: 'live-not-running',
        detail: {
          root: dir,
          startCommand: `forgeax dev start --root ${JSON.stringify(dir)} --rhi-capture true`,
        },
      },
    });

    liveDevMocks.control.mockResolvedValueOnce({
      ok: true,
      value: { path: tapePath, frameId: 7, digest: 'sha256:abc', runId: 'live-rhi-1' },
    });
    const captured = (await rhiTool.execute({}, fakeContext())) as {
      ok: true;
      value: { url: string; bytes: number; name: string; frameId: number };
    };
    expect(captured.ok).toBe(true);
    expect(captured.value.bytes).toBe(tapePayload.byteLength);
    expect(captured.value.name).toBe('frame.rhitape');
    expect(captured.value.frameId).toBe(7);

    const fetched = await fetch(captured.value.url);
    expect(fetched.status).toBe(200);
    expect(fetched.headers.get('access-control-allow-origin')).toBe('*');
    const bytes = new Uint8Array(await fetched.arrayBuffer());
    expect(Array.from(bytes)).toEqual(Array.from(tapePayload));
  });

  it('loads written ProfileCapture JSON for engine.diagnostics.profile.capture', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'forgeax-diag-prof-'));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const profilePath = join(dir, 'live.profile.json');
    const sampleCapture = {
      schemaVersion: '1.0',
      captureId: 'capture-0001',
      timeUnit: 'microseconds',
      frameLimit: 1,
      eventLimit: 64,
      phaseCatalog: { app: ['frame-total'], render: [] },
      completeness: { status: 'complete', retainedEventCount: 1, droppedEventCount: 0 },
      records: [
        {
          kind: 'phase',
          source: 'app',
          phase: 'frame-total',
          frameId: 1,
          startMicros: 0,
          endMicros: 1200,
          durationMicros: 1200,
        },
      ],
    };
    await writeFile(profilePath, JSON.stringify(sampleCapture));

    const host = createWorkspaceDiagnosticsTools(() => dir);
    cleanup.push(() => host.dispose());
    const profTool = requireTool(host, 'engine.diagnostics.profile.capture');
    liveDevMocks.control.mockResolvedValueOnce({
      ok: true,
      value: {
        captureId: 'capture-0001',
        revision: 'rev-1',
        artifact: { path: profilePath },
      },
    });
    const result = await profTool.execute({ frameLimit: 30 }, fakeContext());
    expect(result).toMatchObject({
      ok: true,
      value: {
        name: 'live.profile.json',
        captureId: 'capture-0001',
        capture: sampleCapture,
      },
    });
  });

  function makeSampleMriReport(
    root: string,
    target: 'browser' | 'wechat' | 'native',
  ): ModularityMriReport {
    return {
      schemaVersion: MODULARITY_MRI_SCHEMA_VERSION,
      generatedAt: '2026-12-28T15:00:00.000Z',
      project: { id: 'sample-game', name: 'Sample Game', root },
      target,
      summary: {
        totalFiles: 1,
        totalRawBytes: 1024,
        totalGzipBytes: 512,
        byCategory: {
          js: { files: 1, rawBytes: 1024, gzipBytes: 512 },
          wasm: { files: 0, rawBytes: 0, gzipBytes: 0 },
          asset: { files: 0, rawBytes: 0, gzipBytes: 0 },
          shader: { files: 0, rawBytes: 0, gzipBytes: 0 },
          font: { files: 0, rawBytes: 0, gzipBytes: 0 },
          html: { files: 0, rawBytes: 0, gzipBytes: 0 },
          other: { files: 0, rawBytes: 0, gzipBytes: 0 },
        },
        enginePackagesTotal: 2,
        enginePackagesUsed: 1,
        enginePackagesUnused: 1,
        capabilitiesBundled: 1,
        capabilitiesPruned: 0,
        duplicateModuleWarnings: [],
      },
      files: [
        { path: 'assets/index.js', category: 'js', rawBytes: 1024, gzipBytes: 512, isEntry: true },
      ],
      wasm: [],
      packages: [],
      capabilities: [],
    };
  }

  async function writeStubAnalyzeCli(dir: string, script: string): Promise<string> {
    const cliPath = join(dir, 'stub-cli.mjs');
    await writeFile(cliPath, script, 'utf8');
    await chmod(cliPath, 0o755);
    return cliPath;
  }

  it('reads cold, valid, and corrupted cache files via engine.diagnostics.analyze.read', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'forgeax-mri-read-'));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const host = createWorkspaceDiagnosticsTools(() => dir);
    cleanup.push(() => host.dispose());
    const readTool = requireTool(host, 'engine.diagnostics.analyze.read');

    const cold = await readTool.execute({ target: 'browser' }, fakeContext());
    expect(cold).toEqual({
      ok: true,
      value: { target: 'browser', cached: false, report: null },
    });

    const report = makeSampleMriReport(dir, 'browser');
    const cacheDir = join(dir, '.forgeax', 'modularity-mri');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(cacheDir, { recursive: true });
    await writeFile(join(cacheDir, 'browser.json'), JSON.stringify(report), 'utf8');

    const hit = (await readTool.execute({ target: 'browser' }, fakeContext())) as {
      ok: true;
      value: { target: string; cached: boolean; cachedAt: string; report: ModularityMriReport };
    };
    expect(hit.ok).toBe(true);
    expect(hit.value.cached).toBe(true);
    expect(typeof hit.value.cachedAt).toBe('string');
    expect(hit.value.report).toEqual(report);

    const otherTarget = await readTool.execute({ target: 'wechat' }, fakeContext());
    expect(otherTarget).toEqual({
      ok: true,
      value: { target: 'wechat', cached: false, report: null },
    });

    await writeFile(join(cacheDir, 'browser.json'), '{"schemaVersion":"wrong/0"}', 'utf8');
    const corrupt = await readTool.execute({ target: 'browser' }, fakeContext());
    expect(corrupt).toMatchObject({ ok: false, error: { code: 'analyze-cache-invalid' } });
  });

  it('runs isolated analyze subprocess, caches atomically, and preserves parent cwd', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'forgeax-mri-run-'));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const parentCwd = process.cwd();
    const report = makeSampleMriReport(dir, 'native');
    const cliPath = await writeStubAnalyzeCli(
      dir,
      `const args = process.argv.slice(2);\n` +
        `if (args[0] !== 'project' || args[1] !== 'analyze') process.exit(2);\n` +
        `const report = ${JSON.stringify(report)};\n` +
        `process.stdout.write(JSON.stringify({ ok: true, command: 'project analyze', value: report }) + '\\n');\n`,
    );

    const host = createWorkspaceDiagnosticsTools(() => dir, { analyzeCliPath: cliPath });
    cleanup.push(() => host.dispose());
    const runTool = requireTool(host, 'engine.diagnostics.analyze.run');

    const unsupported = await runTool.execute({ target: 'wechat', runtime: true }, fakeContext());
    expect(unsupported).toMatchObject({
      ok: false,
      error: { code: 'analyze-runtime-unsupported' },
    });

    const result = (await runTool.execute({ target: 'native' }, fakeContext())) as {
      ok: true;
      value: {
        target: string;
        cached: boolean;
        cachedAt: string;
        durationMs: number;
        report: ModularityMriReport;
      };
    };
    expect(result.ok).toBe(true);
    expect(result.value.target).toBe('native');
    expect(result.value.cached).toBe(true);
    expect(result.value.report).toEqual(report);
    expect(process.cwd()).toBe(parentCwd);

    const cached = JSON.parse(
      await readFile(join(dir, '.forgeax', 'modularity-mri', 'native.json'), 'utf8'),
    );
    expect(cached).toEqual(report);
  });

  it('supports abort, allows concurrent status, and rejects bad JSON or oversized stdout', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'forgeax-mri-edge-'));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    liveDevMocks.status.mockResolvedValue({
      ok: true,
      value: { phase: 'stopped', rhiCapture: false },
    });

    const slowCli = await writeStubAnalyzeCli(
      dir,
      `setTimeout(() => { process.stdout.write('{"ok":true}'); }, 10_000);\n`,
    );
    const slowHost = createWorkspaceDiagnosticsTools(() => dir, {
      analyzeCliPath: slowCli,
      analyzeKillGraceMs: 250,
    });
    cleanup.push(() => slowHost.dispose());
    const abortController = new AbortController();
    const slowRun = requireTool(slowHost, 'engine.diagnostics.analyze.run').execute(
      { target: 'browser' },
      {
        caller: { clientId: 'view-test' },
        signal: abortController.signal,
      } as unknown as ToolExecutionContext,
    );
    const concurrentStatus = await requireTool(slowHost, 'engine.diagnostics.status').execute(
      {},
      fakeContext(),
    );
    expect(concurrentStatus).toMatchObject({ ok: true, value: { phase: 'stopped' } });
    abortController.abort();
    const aborted = await slowRun;
    expect(aborted).toMatchObject({ ok: false, error: { code: 'analyze-aborted' } });

    const badCli = await writeStubAnalyzeCli(dir, `process.stdout.write('not-json');\n`);
    const badHost = createWorkspaceDiagnosticsTools(() => dir, { analyzeCliPath: badCli });
    cleanup.push(() => badHost.dispose());
    const invalid = await requireTool(badHost, 'engine.diagnostics.analyze.run').execute(
      { target: 'browser' },
      fakeContext(),
    );
    expect(invalid).toMatchObject({ ok: false, error: { code: 'analyze-invalid-report' } });

    const bigCli = await writeStubAnalyzeCli(dir, `process.stdout.write('x'.repeat(2048));\n`);
    const bigHost = createWorkspaceDiagnosticsTools(() => dir, {
      analyzeCliPath: bigCli,
      maxAnalyzeStdoutBytes: 1024,
      analyzeKillGraceMs: 250,
    });
    cleanup.push(() => bigHost.dispose());
    const tooLarge = await requireTool(bigHost, 'engine.diagnostics.analyze.run').execute(
      { target: 'browser' },
      fakeContext(),
    );
    expect(tooLarge).toMatchObject({ ok: false, error: { code: 'analyze-report-too-large' } });
  });
});
