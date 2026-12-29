import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { collectFacades, loadOrBuildApiIndex } from '../api-inspect/index-cache.js';
import { apiInspectCommand, formatApiInspectOutput } from '../api-inspect.js';
import {
  coerceSchemaArgs,
  detectFastPathCommand,
  detectFastPathHelp,
  parseFastPathArgs,
  runFastPathCli,
} from '../cli-fast-path.js';
import { runUnifiedCli } from '../unified-cli.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('CLI fast-path dispatch', () => {
  it('detects hot built-in commands and built-in leaf help while falling back for groups, tree, input, and other commands', () => {
    expect(detectFastPathCommand(['dev', 'status', '--json'])).toBe('dev status');
    expect(detectFastPathCommand(['dev', 'look', '--hide-ui', '--json'])).toBe('dev look');
    expect(detectFastPathCommand(['dev', 'reload', '--force'])).toBe('dev reload');
    expect(detectFastPathCommand(['dev', 'stop'])).toBe('dev stop');
    expect(detectFastPathCommand(['dev', 'start', '--headless', 'true'])).toBe('dev start');
    expect(detectFastPathCommand(['project', 'check', '--json'])).toBe('project check');

    // Static built-in leaf help routes to fast-path.
    expect(detectFastPathCommand(['help', 'dev', 'look', '--json'])).toBe('help dev look');
    expect(detectFastPathCommand(['dev', 'status', '--help'])).toBe('help dev status');
    expect(detectFastPathCommand(['dev', 'look', '-h'])).toBe('help dev look');
    expect(detectFastPathCommand(['help', 'dev look', '--json'])).toBe('help dev look');
    expect(detectFastPathHelp(['dev', 'look', '--help', '--json'])).toBe('dev look');

    // Root help, groups, --tree, --input, and unknown/project paths fall back to unified-cli.
    expect(detectFastPathCommand(['help'])).toBeUndefined();
    expect(detectFastPathCommand(['help', '--json'])).toBeUndefined();
    expect(detectFastPathCommand(['help', 'dev'])).toBeUndefined();
    expect(detectFastPathCommand(['help', 'dev', 'look', '--tree'])).toBeUndefined();
    expect(detectFastPathCommand(['help', 'custom', 'project-cmd'])).toBeUndefined();
    expect(detectFastPathCommand(['dev', 'look', '--input', '{}'])).toBeUndefined();
    expect(detectFastPathCommand(['project', 'build'])).toBeUndefined();
  });

  it('parses and coerces flags strictly matching tool schemas including dev look flatNames and settleFrames', () => {
    const look = parseFastPathArgs([
      'dev',
      'look',
      '--root',
      '/tmp/proj',
      '--hide-ui',
      '--flat-names',
      '--settle-frames',
      '4',
      '--cameras',
      '[{"position":[0,2,5],"target":[0,0,0]}]',
      '--samples',
      '[[100,200]]',
      '--regions',
      '[[0,1,30,40]]',
      '--ready-timeout-ms',
      '5000',
      '--json',
    ]);
    expect(look).toMatchObject({
      command: 'dev look',
      json: true,
      args: {
        hideUi: true,
        flatNames: true,
        settleFrames: 4,
        cameras: [{ position: [0, 2, 5], target: [0, 0, 0] }],
        samples: [[100, 200]],
        regions: [[0, 1, 30, 40]],
        readyTimeoutMs: 5000,
      },
    });

    const start = parseFastPathArgs([
      'dev',
      'start',
      '--headless',
      'true',
      '--port',
      '5174',
      '--backend',
      'software',
    ]);
    expect(start.args).toEqual({ headless: true, port: 5174, backend: 'software' });

    expect(() => parseFastPathArgs(['dev', 'status', '--bogus'])).toThrow(/unknown command flag/);
    expect(() => parseFastPathArgs(['dev', 'start', '--port', '99999'])).toThrow(/<= 65535/);
    expect(() => parseFastPathArgs(['dev', 'look', '--samples', 'not-json'])).toThrow(
      /expects JSON/,
    );
  });

  it('executes dev status directly without Cordis startup overhead', async () => {
    const projRoot = mkdtempSync(join(tmpdir(), 'forgeax-fast-cli-'));
    tempDirs.push(projRoot);

    const first = await runFastPathCli(['dev', 'status', '--root', projRoot, '--json']);
    expect(first).toMatchObject({
      ok: true,
      command: 'dev status',
      value: { root: projRoot, phase: 'stopped' },
    });

    // Warm direct dispatch (no Cordis startup or ToolClient schema registration) runs in milliseconds.
    const started = performance.now();
    const res = await runFastPathCli(['dev', 'status', '--root', projRoot, '--json']);
    const elapsedMs = performance.now() - started;

    expect(res).toMatchObject({
      ok: true,
      command: 'dev status',
      value: { root: projRoot, phase: 'stopped' },
    });
    expect(elapsedMs).toBeLessThan(200);
  });

  it('fast-paths help dev look --json and matches unified-cli schema identically', async () => {
    const projRoot = mkdtempSync(join(tmpdir(), 'forgeax-fast-help-'));
    tempDirs.push(projRoot);

    for (const argv of [
      ['help', 'dev', 'look', '--root', projRoot, '--json'],
      ['dev', 'look', '--help', '--root', projRoot, '--json'],
      ['help', 'project', 'check', '--root', projRoot, '--json'],
      ['help', 'api', '--root', projRoot, '--json'],
      ['help', 'dev', 'start', '--root', projRoot, '--json'],
      ['help', 'project', 'build', '--root', projRoot, '--json'],
    ]) {
      expect(detectFastPathHelp(argv)).toBeDefined();
      const fast = await runFastPathCli(argv, { presentation: 'compact' });
      const unified = await runUnifiedCli(argv, { presentation: 'compact' });
      expect(fast).toEqual(unified);
    }

    // Fast-path help executes in sub-millisecond in-process time with zero Host startup.
    const t0 = performance.now();
    const fastLook = await runFastPathCli(['help', 'dev', 'look', '--json'], {
      presentation: 'compact',
    });
    const elapsedMs = performance.now() - t0;
    expect(fastLook?.ok).toBe(true);
    expect(fastLook?.command).toBe('dev look');
    expect(elapsedMs).toBeLessThan(50);
  }, 30_000);
});

describe('api-inspect content-keyed shared cache & warm query speed', () => {
  it('reuses the shared cache across fresh installs with different mtimes and serves warm queries rapidly', async () => {
    const sharedCacheDir = mkdtempSync(join(tmpdir(), 'forgeax-api-shared-'));
    const projA = mkdtempSync(join(tmpdir(), 'forgeax-api-proj-a-'));
    const projB = mkdtempSync(join(tmpdir(), 'forgeax-api-proj-b-'));
    tempDirs.push(sharedCacheDir, projA, projB);

    const makeFakeEngine = (root: string, mtimeOffsetSec: number): void => {
      const engineDir = join(root, 'node_modules/@forgeax/engine');
      mkdirSync(join(engineDir, 'dist/facades'), { recursive: true });
      const pkgPath = join(engineDir, 'package.json');
      const facadePath = join(engineDir, 'dist/facades/render.d.ts');
      writeFileSync(
        pkgPath,
        JSON.stringify({
          name: '@forgeax/engine',
          version: '9.9.9-test',
          exports: {
            './*': { types: './dist/facades/*.d.ts', import: './dist/facades/*.mjs' },
          },
        }),
      );
      writeFileSync(
        facadePath,
        'export interface Camera { readonly fov: number; readonly near: number; }\n' +
          'export interface DirectionalLight { readonly intensity: number; }\n',
      );
      const t = new Date(Date.now() - mtimeOffsetSec * 1000);
      utimesSync(pkgPath, t, t);
      utimesSync(facadePath, t, t);
    };

    makeFakeEngine(projA, 120);
    makeFakeEngine(projB, 10);

    const prevCacheDir = process.env.FORGEAX_API_CACHE_DIR;
    process.env.FORGEAX_API_CACHE_DIR = sharedCacheDir;
    try {
      // Cold build on Project A populates the shared cache keyed by content hash.
      const first = await apiInspectCommand({ root: projA, query: 'Camera,DirectionalLight' });
      expect(first.ok).toBe(true);

      // Project B has completely different file mtimes -> must still hit shared cache!
      const pkgB = join(projB, 'node_modules/@forgeax/engine/package.json');
      const { engineVersion, facades } = collectFacades(pkgB);
      const sharedCheck = await loadOrBuildApiIndex(projB, pkgB, engineVersion, facades);
      expect(sharedCheck.cacheHit).toBe(true);

      const second = await apiInspectCommand({ root: projB, query: 'Camera,DirectionalLight' });
      expect(second.ok).toBe(true);

      // Subsequent warm query on Project B hits in-memory/disk cache cleanly.
      const warmStart = performance.now();
      const third = await apiInspectCommand({ root: projB, query: 'Camera' });
      const warmElapsedMs = performance.now() - warmStart;
      expect(third.ok).toBe(true);
      expect(warmElapsedMs).toBeLessThan(1_000);
    } finally {
      if (prevCacheDir === undefined) delete process.env.FORGEAX_API_CACHE_DIR;
      else process.env.FORGEAX_API_CACHE_DIR = prevCacheDir;
    }
  });

  it('caches ECS Component defaults in the disk index so warm queries never dynamically import runtime .mjs', async () => {
    const sharedCacheDir = mkdtempSync(join(tmpdir(), 'forgeax-api-comp-shared-'));
    const projRoot = mkdtempSync(join(tmpdir(), 'forgeax-api-comp-proj-'));
    tempDirs.push(sharedCacheDir, projRoot);

    const engineDir = join(projRoot, 'node_modules/@forgeax/engine');
    mkdirSync(join(engineDir, 'dist/facades'), { recursive: true });
    writeFileSync(
      join(engineDir, 'package.json'),
      JSON.stringify({
        name: '@forgeax/engine',
        version: '9.9.10-comp-test',
        exports: {
          './*': { types: './dist/facades/*.d.ts', import: './dist/facades/*.mjs' },
        },
      }),
    );
    writeFileSync(
      join(engineDir, 'dist/facades/render.d.ts'),
      [
        'export type Component<Name extends string, Fields> = { readonly name: Name; readonly fields: Fields };',
        'export declare const Camera: Component<"Camera", { readonly fov: { readonly type: "f32" }; readonly near: { readonly type: "f32" }; }>;',
        'export declare const DirectionalLight: Component<"DirectionalLight", { readonly intensity: { readonly type: "f32" }; readonly range: { readonly type: "f32" }; readonly color: { readonly type: "vec3" }; }>;',
      ].join('\n'),
    );
    const runtimePath = join(engineDir, 'dist/facades/render.mjs');
    writeFileSync(
      runtimePath,
      [
        'export const Camera = { fields: { fov: { default: 1.047198 }, near: { default: 0.1 } } };',
        'export const DirectionalLight = { fields: { intensity: { default: 3.5 }, range: { default: Infinity }, color: { default: new Float32Array([1, 0.95, 0.9]) } } };',
      ].join('\n'),
    );

    const prevCacheDir = process.env.FORGEAX_API_CACHE_DIR;
    process.env.FORGEAX_API_CACHE_DIR = sharedCacheDir;
    try {
      // Cold query extracts Component defaults from render.mjs and persists them to disk cache.
      const first = await apiInspectCommand({
        root: projRoot,
        query: 'Camera,DirectionalLight',
      });
      expect(first.ok).toBe(true);
      const firstText = first.ok ? formatApiInspectOutput(first.value) : '';
      expect(firstText).toContain('fov: f32 = 1.047198');
      expect(firstText).toContain('near: f32 = 0.1');
      expect(firstText).toContain('intensity: f32 = 3.5');
      expect(firstText).toContain('range: f32 = Infinity');
      expect(firstText).toContain('color: vec3 = [1, 0.95, 0.9]');

      const diskCache = JSON.parse(
        readFileSync(join(projRoot, '.forgeax/cache/api-inspect-v1.json'), 'utf8'),
      ) as { componentDefaults?: Record<string, unknown> };
      expect(diskCache.componentDefaults?.['render::Camera']).toBeDefined();
      expect(diskCache.componentDefaults?.['render::DirectionalLight']).toBeDefined();

      // Remove runtime .mjs on disk: a warm query MUST produce identical defaults from cache
      // without attempting any dynamic import of runtime .mjs!
      rmSync(runtimePath);
      const second = await apiInspectCommand({
        root: projRoot,
        query: 'Camera,DirectionalLight',
      });
      expect(second.ok).toBe(true);
      const secondText = second.ok ? formatApiInspectOutput(second.value) : '';
      expect(secondText).toBe(firstText);
    } finally {
      if (prevCacheDir === undefined) delete process.env.FORGEAX_API_CACHE_DIR;
      else process.env.FORGEAX_API_CACHE_DIR = prevCacheDir;
    }
  });

  it('routes rhi capture, profile capture, and backend help leaves through static fast-path', async () => {
    expect(detectFastPathHelp(['help', 'rhi', 'capture'])).toBe('rhi capture');
    expect(detectFastPathHelp(['help', 'profile', 'capture'])).toBe('profile capture');
    expect(detectFastPathHelp(['help', 'backend', 'status'])).toBe('backend status');
    expect(detectFastPathHelp(['help', 'project', 'view'])).toBe('project view');

    const rhiHelp = await runFastPathCli(['help', 'rhi', 'capture', '--json']);
    expect(rhiHelp).toMatchObject({
      ok: true,
      command: 'rhi capture',
      value: { path: 'rhi capture' },
    });
    const profileHelp = await runFastPathCli(['help', 'profile', 'capture', '--json']);
    expect(profileHelp).toMatchObject({
      ok: true,
      command: 'profile capture',
      value: { path: 'profile capture' },
    });
  });

  it('passes named flags through open object schemas without properties (e.g. live backend view.start --project) while rejecting unknown flags on closed schemas', () => {
    expect(coerceSchemaArgs({ project: '/tmp/game' }, { type: 'object' })).toEqual({
      project: '/tmp/game',
    });
    expect(
      coerceSchemaArgs(
        { project: '/tmp/game', headless: 'true' },
        {
          type: 'object',
          properties: { project: { type: 'string' }, headless: { type: 'boolean' } },
        },
      ),
    ).toEqual({ project: '/tmp/game', headless: true });
    expect(() =>
      coerceSchemaArgs(
        { bogusFlag: '1' },
        { type: 'object', properties: { project: { type: 'string' } } },
      ),
    ).toThrow(/unknown command flag --bogus-flag/);
  });
});
