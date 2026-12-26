import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createLiveProjectRefresher,
  formatPackDiagnosticsError,
  type LiveProjectRefreshContext,
} from '../build/live-project-refresh.js';
import { failureSummary } from '../failure-summary.js';
import {
  createDebouncedProjectWatcher,
  deserializeProjectChildError,
  executeExplicitLiveReload,
  isSourceRevisionConflictError,
  serializeProjectChildError,
} from '../live-dev-guards.js';

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('isSourceRevisionConflictError', () => {
  it('matches pack-source-revision-conflict by structured code or cause chain', () => {
    expect(isSourceRevisionConflictError({ code: 'pack-source-revision-conflict' })).toBe(true);
    expect(
      isSourceRevisionConflictError({
        code: 'catalog-scan-failed',
        cause: { code: 'pack-source-revision-conflict' },
      }),
    ).toBe(true);
    expect(
      isSourceRevisionConflictError({
        code: 'live-not-ready',
        detail: { cause: { code: 'pack-source-revision-conflict' } },
      }),
    ).toBe(true);
    expect(
      isSourceRevisionConflictError(new Error('failed: pack-source-revision-conflict at entry')),
    ).toBe(true);
  });

  it('matches concurrent plugin compilation source change errors', () => {
    expect(
      isSourceRevisionConflictError(
        new Error('plugin-bootstrap-failed: source changed during plugin compilation'),
      ),
    ).toBe(true);
  });

  it('does not match unrelated build or syntax errors', () => {
    expect(isSourceRevisionConflictError(new Error('WGSL parse failure'))).toBe(false);
    expect(isSourceRevisionConflictError(null)).toBe(false);
    expect(isSourceRevisionConflictError(undefined)).toBe(false);
  });
});

describe('structured Pack & IPC error preservation', () => {
  it('preserves TS syntax error file path, line number, and message instead of flattening to catalog-rebuild-failed', () => {
    const err = formatPackDiagnosticsError([
      {
        code: 'catalog-rebuild-failed',
        severity: 'blocking',
        authority: 'producer',
        expected: 'the changed source to produce an accepted Catalog snapshot',
        hint: 'repair the source, rebuild, and retry the Catalog update',
        cause: {
          code: 'scriptable-pack-load-failed',
          expected: 'valid TypeScript module',
          hint: 'SyntaxError in src/game.ts:42:10: Unexpected token',
          detail: {
            sourcePath: '/project/src/game.ts',
            line: 42,
            column: 10,
            message: 'Unexpected token',
          },
        },
      },
    ]);
    expect(err.code).toBe('scriptable-pack-load-failed');
    expect(err.message).toContain('src/game.ts');
    expect(err.message).toContain('42');
    expect(err.message).toContain('Unexpected token');
    expect(err.message).not.toBe('catalog-rebuild-failed');
    expect(isSourceRevisionConflictError(err)).toBe(false);

    const wire = serializeProjectChildError(err);
    const hydrated = deserializeProjectChildError(err.message, wire);
    expect(hydrated.code).toBe('scriptable-pack-load-failed');
    expect(hydrated.detail).toMatchObject({
      sourcePath: '/project/src/game.ts',
      line: 42,
      column: 10,
      message: 'Unexpected token',
    });
  });

  it('preserves pack-source-revision-conflict code and retryableConflict flag across IPC', () => {
    const err = formatPackDiagnosticsError([
      {
        code: 'catalog-rebuild-failed',
        hint: 'repair the source, rebuild, and retry the Catalog update',
        cause: {
          code: 'pack-source-revision-conflict',
          expected: 'stable source bytes during scan',
          hint: 'source changed during scan',
          detail: { sourcePath: '/project/assets/scene.pack.ts' },
        },
      },
    ]);
    expect(err.code).toBe('pack-source-revision-conflict');
    expect(err.retryableConflict).toBe(true);
    expect(isSourceRevisionConflictError(err)).toBe(true);

    const wire = serializeProjectChildError(err);
    expect(wire.code).toBe('pack-source-revision-conflict');
    expect(wire.retryableConflict).toBe(true);

    const hydrated = deserializeProjectChildError('wrapped failure', wire);
    expect(hydrated.code).toBe('pack-source-revision-conflict');
    expect(hydrated.retryableConflict).toBe(true);
    expect(isSourceRevisionConflictError(hydrated)).toBe(true);
  });

  it('surfaces concrete leaf transpile/syntax error buried under nested scan-failed -> detail.subDiagnostics', () => {
    const err = formatPackDiagnosticsError([
      {
        code: 'scan-failed',
        expected: 'an authoritative Catalog projection before publishing a generation',
        hint: 'inspect catalog diagnostics, repair the root, rebuild, and retry',
        detail: {
          stage: 'scan',
          subDiagnostics: [
            {
              code: 'scan-failed',
              detail: {
                subDiagnostics: [
                  {
                    code: 'pack-malformed-meta',
                    detail: {
                      sourcePath: '/project/assets/treadwheel-crane.pack.ts',
                    },
                    cause: {
                      code: 'scriptable-pack-transpile-failed',
                      message:
                        "ScriptablePack TypeScript transpile failed for /project/assets/treadwheel-crane.pack.ts: treadwheel-crane.ts:42:10: Expected ';'",
                    },
                  },
                ],
              },
            },
          ],
        },
      },
    ]);
    expect(err.code).toBe('scriptable-pack-transpile-failed');
    expect(err.message.indexOf('treadwheel-crane.ts:42:10')).toBeGreaterThanOrEqual(0);
    // Concrete leaf error must appear RIGHT AT THE FRONT before any wrapper noise.
    expect(err.message.indexOf('treadwheel-crane.ts:42:10')).toBeLessThan(180);
    expect(err.hint).toContain('treadwheel-crane.ts:42:10');
    expect(err.hint).toContain("Expected ';'");
  });

  it('catches nested scan-failed thrown by pack.rebuildCatalogInPlace and hoists the concrete file:line syntax error to the front of message and hint', async () => {
    const root = await mkdtemp(join(tmpdir(), 'forgeax-refresh-syntax-'));
    tempDirs.push(root);
    await mkdir(join(root, 'assets'), { recursive: true });
    const packPath = join(root, 'assets', 'treadwheel-crane.pack.ts');
    await writeFile(packPath, 'export const broken = ;\n');

    const nestedScanError = {
      code: 'scan-failed',
      expected: 'an authoritative Catalog projection before publishing a generation',
      hint: 'inspect catalog diagnostics, repair the root, rebuild, and retry',
      detail: {
        stage: 'scan',
        subDiagnostics: [
          {
            code: 'scan-failed',
            cause: {
              code: 'pack-malformed-meta',
              detail: { sourcePath: packPath },
              cause: new Error("treadwheel-crane.ts:42:10: Expected ';'"),
            },
          },
        ],
      },
      cause: {
        code: 'scan-failed',
        hint: 'inspect catalog diagnostics, repair the root, rebuild, and retry',
      },
    };

    const refresher = createLiveProjectRefresher({
      facts: {
        id: 'test-game',
        root,
        roots: {},
        shaderPublication: 'source',
      } as unknown as LiveProjectRefreshContext['facts'],
      realProjectRoot: root,
      generated: join(root, '.forgeax', 'generated'),
      realGeneratedRoot: join(root, '.forgeax', 'generated'),
      projectRoots: [join(root, 'assets')],
      projectInputPaths: new Set<string>(),
      cookerWatchFiles: new Set<string>(),
      renderFeaturePaths: [],
      authoredPacks: [],
      projectTools: [],
      materialPackages: [],
      initialDeclarations: new Map(),
      initialSourceInventory: {
        assets: new Map(),
        deferred: [],
        sourceInputs: new Map([[packPath, 'sha256:previous']]),
        sourceSnapshot: {
          paths: [packPath],
        } as unknown as LiveProjectRefreshContext['initialSourceInventory']['sourceSnapshot'],
        filesystemInputs: undefined,
      },
      pack: {
        catalogSnapshot: () => [],
        rebuildCatalogInPlace: async () => {
          throw nestedScanError;
        },
        runtimeBinding: () => undefined,
        readPluginDefinitions: async () => [],
      } as unknown as LiveProjectRefreshContext['pack'],
      runtimeProjection: {
        updateSourceInputs: () => undefined,
      } as unknown as LiveProjectRefreshContext['runtimeProjection'],
      mainPrograms: {
        refreshInPlace: async () => undefined,
      } as unknown as LiveProjectRefreshContext['mainPrograms'],
    });

    let caught: unknown;
    try {
      await refresher.refreshInPlace();
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    const err = caught as Error & { readonly code?: string; readonly hint?: string };
    expect(err.code).toBe('pack-malformed-meta');
    expect(err.message.startsWith("treadwheel-crane.ts:42:10: Expected ';'")).toBe(true);
    expect(err.hint?.startsWith("treadwheel-crane.ts:42:10: Expected ';'")).toBe(true);
    expect(err.message).not.toMatch(/^scan-failed/);
    expect(err.hint).not.toMatch(/^scan-failed/);
    expect(failureSummary(err)).not.toContain('scan-failed');
  });
});

describe('createDebouncedProjectWatcher', () => {
  it('coalesces a rapid 3-file burst edit into a single callback and ignores excluded directories', async () => {
    const root = await mkdtemp(join(tmpdir(), 'forgeax-watch-burst-'));
    tempDirs.push(root);
    await mkdir(join(root, 'src'), { recursive: true });
    await mkdir(join(root, '.forgeax'), { recursive: true });
    await mkdir(join(root, 'shots'), { recursive: true });
    // Allow macOS FSEvents to flush setup mkdir events before attaching the watcher.
    await new Promise((r) => setTimeout(r, 150));

    let callbacks = 0;
    let cancelOnNextActivity = false;
    let cancelledActivity = false;
    const watcher = createDebouncedProjectWatcher(
      root,
      () => {
        callbacks += 1;
      },
      {
        debounceMs: 120,
        ignoredPaths: new Set([join(root, 'custom-ignored')]),
        onActivity: () => {
          if (cancelOnNextActivity) {
            cancelledActivity = true;
            // Cancel right after schedule() arms the debounce timer.
            queueMicrotask(() => watcher.cancelPending());
          }
        },
      },
    );
    expect(watcher.active).toBe(true);
    try {
      // Excluded directories must not trigger any reload callback.
      await writeFile(join(root, '.forgeax', 'dev.log'), 'noise\n');
      await writeFile(join(root, 'shots', 'frame.png'), 'png');
      await new Promise((r) => setTimeout(r, 200));
      expect(callbacks).toBe(0);

      // Rapid 3-file burst (35ms apart < 120ms debounce) coalesces into ONE callback.
      await writeFile(join(root, 'src', 'a.ts'), 'export const a = 1;\n');
      await new Promise((r) => setTimeout(r, 35));
      await writeFile(join(root, 'src', 'b.ts'), 'export const b = 2;\n');
      await new Promise((r) => setTimeout(r, 35));
      await writeFile(join(root, 'src', 'c.ts'), 'export const c = 3;\n');

      // Wait for debounce window to settle.
      await new Promise((r) => setTimeout(r, 250));
      expect(callbacks).toBe(1);

      // cancelPending() clears an armed debounce timer without closing the watcher.
      cancelOnNextActivity = true;
      await writeFile(join(root, 'src', 'a.ts'), 'export const a = 2;\n');
      await new Promise((r) => setTimeout(r, 250));
      expect(cancelledActivity).toBe(true);
      expect(callbacks).toBe(1);
    } finally {
      watcher.close();
    }
  });
});

describe('executeExplicitLiveReload', () => {
  it('passes coldRebuild: true when --rebuild is requested so warm in-place refresh is bypassed', async () => {
    const calls: Array<
      { readonly pageOnly?: boolean; readonly coldRebuild?: boolean } | undefined
    > = [];
    const result = await executeExplicitLiveReload(
      {
        snapshot: false,
        isReadyClean: () => true,
        currentInputs: () => 'v1',
        reloadInFlight: () => undefined,
        reloadRequested: () => false,
        activeReloadReason: () => 'startup',
        reloadPageOpened: () => true,
        markCoalesceIfCurrent: () => undefined,
        checkInputs: async () => 'v1',
        hasLatchedFault: async () => false,
        triggerReload: async (options) => {
          calls.push(options);
        },
      },
      false,
      true,
    );
    expect(result).toEqual({ reused: false });
    expect(calls).toEqual([{ pageOnly: false, coldRebuild: true }]);
  });
});
