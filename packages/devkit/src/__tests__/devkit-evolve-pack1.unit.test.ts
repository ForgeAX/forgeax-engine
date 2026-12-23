import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { formatApiInspectOutput } from '../api-inspect/format.js';
import { querySymbolsFromIndex } from '../api-inspect/query.js';
import type { IndexedFacadeRecord, IndexedFileRecord } from '../api-inspect/types.js';
import { parseApiFastPathArgs } from '../api-inspect.js';
import {
  captureRenderFailure,
  classifyWebGpuShaderError,
  ShaderErrorLatch,
} from '../capture-render-failure.js';
import { safeJsonValue, wrapLiveEvalCode } from '../live-dev.js';
import { isExcludedInputDirectoryName, readLiveProjectInputs } from '../live-project-inputs.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('WGSL/shader error latch and fail-fast diagnostics', () => {
  it('latches the first WGSL compiler error and never evicts it on per-frame Invalid RenderPipeline spam', () => {
    const latch = new ShaderErrorLatch();
    const wgslError =
      'Error while parsing WGSL: :42:12 error: unresolved value "roughnessScale"\nWhile calling [Device].CreateShaderModule';
    const first = latch.record({ source: 'console', message: wgslError });
    expect(first).toMatchObject({
      severity: 'shader-compile',
      source: 'console',
      message: wgslError,
      count: 1,
    });

    // Simulate 50 subsequent per-frame pipeline validation cascade errors.
    for (let i = 0; i < 50; i++) {
      latch.record({
        source: 'console',
        message: '[Invalid RenderPipeline "custom-water"] is invalid.',
      });
    }

    const latched = latch.read();
    expect(latched).toMatchObject({
      severity: 'shader-compile',
      message: wgslError,
      count: 51,
    });
  });

  it('upgrades a secondary pipeline-validation latch when a primary WGSL compiler error arrives', () => {
    const latch = new ShaderErrorLatch();
    latch.record({
      source: 'renderer',
      code: 'queue-submit-failed',
      message: '[Invalid RenderPipeline] is invalid.',
      frame: 1,
    });
    expect(latch.read()?.severity).toBe('pipeline-validation');

    const rootCause = 'CreateShaderModule failed: Error while parsing WGSL line 18';
    latch.record({
      source: 'console',
      message: rootCause,
    });
    expect(latch.read()).toMatchObject({
      severity: 'shader-compile',
      message: rootCause,
      count: 2,
    });
  });

  it('ignores non-shader console messages and surfaces firstError in captureRenderFailure', () => {
    expect(classifyWebGpuShaderError('Loaded 12 assets in 42ms')).toBeNull();
    expect(classifyWebGpuShaderError('Error while parsing WGSL: unexpected token')).toBe(
      'shader-compile',
    );
    expect(classifyWebGpuShaderError('[Invalid RenderPipeline] is invalid')).toBe(
      'pipeline-validation',
    );

    const failure = captureRenderFailure({
      pixels: {
        width: 320,
        height: 180,
        sampledPixels: 100,
        lumaMin: 0,
        lumaMax: 0,
        lumaRange: 0,
        varyingPixels: 0,
        rendered: false,
      },
      runtime: {
        title: 'test',
        canvas: { width: 320, height: 180 },
        domUi: { rootChildren: 0, openShadowRoots: 0, textWitness: '' },
        adapter: null,
        adapterError: null,
        engineFrameId: 5,
        captureReady: null,
        fatalError: null,
        rendererError: {
          code: 'queue-submit-failed',
          message: '[Invalid RenderPipeline] is invalid.',
          frame: 5,
          framesAgo: 0,
          count: 12,
          firstError: {
            code: 'shader-compile-failed',
            message: 'Error while parsing WGSL: :14:3 error: unknown type "vec5f"',
            frame: 1,
          },
        },
        singleHtml: null,
        userAgent: 'test',
      },
    });
    expect(failure?.reason).toBe('renderer-error');
    expect(failure?.hint).toContain('unknown type "vec5f"');
  });
});

describe('live project file-watcher ignore rules', () => {
  it('excludes shots/, .shots-tmp/, .shots/, screenshots/, .forgeax/, dist/, and node_modules/', async () => {
    expect(isExcludedInputDirectoryName('shots')).toBe(true);
    expect(isExcludedInputDirectoryName('.shots')).toBe(true);
    expect(isExcludedInputDirectoryName('.shots-tmp')).toBe(true);
    expect(isExcludedInputDirectoryName('.shots.r13')).toBe(true);
    expect(isExcludedInputDirectoryName('screenshots')).toBe(true);
    expect(isExcludedInputDirectoryName('.screenshots-tmp')).toBe(true);
    expect(isExcludedInputDirectoryName('.forgeax')).toBe(true);
    expect(isExcludedInputDirectoryName('dist')).toBe(true);
    expect(isExcludedInputDirectoryName('node_modules')).toBe(true);
    expect(isExcludedInputDirectoryName('assets')).toBe(false);
    expect(isExcludedInputDirectoryName('src')).toBe(false);

    const root = await makeTempDir('forgeax-watcher-ignore-');
    await writeFile(join(root, 'forge.json'), '{"id":"demo"}\n');
    await mkdir(join(root, 'assets'), { recursive: true });
    await writeFile(join(root, 'assets', 'scene.ts'), 'export const x = 1;\n');

    const baseline = await readLiveProjectInputs(root);

    // Writing screenshots into shots/ and .shots-tmp/ must NOT change the input digest.
    for (const dir of ['shots', '.shots', '.shots-tmp', '.shots-r13', 'screenshots']) {
      await mkdir(join(root, dir), { recursive: true });
      await writeFile(join(root, dir, '01-current-game.png'), Buffer.from([137, 80, 78, 71]));
    }
    expect(await readLiveProjectInputs(root)).toBe(baseline);

    // Writing to an arbitrary custom `dev look --output` directory registered in ignoredPaths must NOT reload.
    const customOutputDir = join(root, 'custom-look-captures');
    const ignored = new Set([customOutputDir]);
    const beforeCustom = await readLiveProjectInputs(root, undefined, ignored);
    await mkdir(customOutputDir, { recursive: true });
    await writeFile(join(customOutputDir, '01-hero.png'), Buffer.from([137, 80, 78, 71]));
    expect(await readLiveProjectInputs(root, undefined, ignored)).toBe(beforeCustom);

    // Actual project source edits STILL trigger invalidation.
    await writeFile(join(root, 'assets', 'scene.ts'), 'export const x = 2;\n');
    expect(await readLiveProjectInputs(root, undefined, ignored)).not.toBe(beforeCustom);
  });
});

describe('dev eval JSON serialization', () => {
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as FunctionConstructor;

  async function runWrappedEval(code: string, lease = false): Promise<unknown> {
    const wrapped = wrapLiveEvalCode(code, { lease });
    const fn = new AsyncFunction(
      'world',
      'renderer',
      'assets',
      'rhiCapture',
      'simulation',
      'profiler',
      'execution',
      'plugins',
      '_import',
      wrapped,
    );
    return fn({}, {}, {}, undefined, {}, undefined, {}, {}, async () => ({}));
  }

  /** Mirrors packages/app/src/internal/browser-remote-bridge.ts assertJsonSafe. */
  function assertBridgeJsonSafe(value: unknown, ancestors = new WeakSet<object>()): void {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) throw new TypeError('non-finite number');
      return;
    }
    if (typeof value !== 'object') throw new TypeError(`not JSON-safe: ${typeof value}`);
    if (ancestors.has(value)) throw new TypeError('cyclic value');
    const proto = Object.getPrototypeOf(value);
    if (!Array.isArray(value) && proto !== Object.prototype && proto !== null)
      throw new TypeError('custom prototype');
    ancestors.add(value);
    try {
      if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++) {
          if (!Object.hasOwn(value, i)) throw new TypeError('sparse array');
          assertBridgeJsonSafe(value[i], ancestors);
        }
      } else {
        for (const key of Object.keys(value))
          assertBridgeJsonSafe((value as Record<string, unknown>)[key], ancestors);
      }
    } finally {
      ancestors.delete(value);
    }
  }

  it('safely serializes BigInt, undefined, typed arrays, Map/Set, non-finite numbers, and circular refs', async () => {
    expect(await runWrappedEval('undefined')).toBeNull();
    expect(await runWrappedEval('const x = 1;')).toBeNull();
    expect(await runWrappedEval('42n')).toBe('42');
    expect(await runWrappedEval('9007199254740993n')).toBe('9007199254740993');

    const complex = await runWrappedEval(`
      const node = { id: 123n, pos: new Float32Array([1, 2.5, -3]), missing: undefined, inf: Infinity, nan: NaN };
      node.self = node;
      return {
        node,
        bigArr: new BigUint64Array([10n, 20n]),
        tags: new Set(['hero', 99n]),
        map: new Map([['k', 7n]]),
      };
    `);
    assertBridgeJsonSafe(complex);
    expect(JSON.parse(JSON.stringify(complex))).toEqual({
      node: {
        id: '123',
        pos: [1, 2.5, -3],
        inf: 'Infinity',
        nan: 'NaN',
        self: '[Circular]',
      },
      bigArr: ['10', '20'],
      tags: ['hero', '99'],
      map: [['k', '7']],
    });

    // safeJsonValue handles undefined and circular references without throwing.
    const cyclic: Record<string, unknown> = { count: 5n, undef: undefined };
    cyclic.loop = cyclic;
    expect(safeJsonValue(undefined)).toBeNull();
    expect(safeJsonValue(cyclic)).toEqual({ count: '5', loop: '[Circular]' });
  });

  it('preserves SyntaxError propagation for malformed scripts', async () => {
    await expect(runWrappedEval('const = ;')).rejects.toThrow(SyntaxError);
  });
});

describe('concise forgeax api batch output', () => {
  it('deduplicates related types and skips deep transitive types in batch mode unless --expand is set', async () => {
    const dir = await makeTempDir('forgeax-api-batch-');
    const typesPath = join(dir, 'render.d.ts');
    const source = [
      'export interface DeepTransitiveB {',
      '  readonly deepFlag: boolean;',
      '  readonly deepPayload: string;',
      '}',
      'export interface DeepTransitiveA {',
      '  readonly nested: DeepTransitiveB;',
      '}',
      'export interface SharedHelper {',
      '  readonly intensity: number;',
      '  readonly extra: DeepTransitiveA;',
      '}',
      'export interface WidgetAlpha {',
      '  readonly helper: SharedHelper;',
      '  readonly alpha: number; // = 1',
      '}',
      'export interface WidgetBeta {',
      '  readonly helper: SharedHelper;',
      '  readonly alphaRef: WidgetAlpha;',
      '  readonly beta: number; // = 2',
      '}',
    ].join('\n');
    await writeFile(typesPath, source, 'utf8');

    const spanOf = (decl: string) => {
      const start = source.indexOf(decl);
      return { start, end: start + decl.length };
    };
    const fileRec: IndexedFileRecord = {
      mtimeMs: 0,
      size: source.length,
      locals: {
        DeepTransitiveB: {
          kind: 'interface',
          ...spanOf(
            'export interface DeepTransitiveB {\n  readonly deepFlag: boolean;\n  readonly deepPayload: string;\n}',
          ),
        },
        DeepTransitiveA: {
          kind: 'interface',
          ...spanOf('export interface DeepTransitiveA {\n  readonly nested: DeepTransitiveB;\n}'),
        },
        SharedHelper: {
          kind: 'interface',
          ...spanOf(
            'export interface SharedHelper {\n  readonly intensity: number;\n  readonly extra: DeepTransitiveA;\n}',
          ),
        },
        WidgetAlpha: {
          kind: 'interface',
          ...spanOf(
            'export interface WidgetAlpha {\n  readonly helper: SharedHelper;\n  readonly alpha: number; // = 1\n}',
          ),
        },
        WidgetBeta: {
          kind: 'interface',
          ...spanOf(
            'export interface WidgetBeta {\n  readonly helper: SharedHelper;\n  readonly alphaRef: WidgetAlpha;\n  readonly beta: number; // = 2\n}',
          ),
        },
      },
    };
    const facade: IndexedFacadeRecord = {
      importPath: '@forgeax/engine/render',
      typesPath,
      symbols: {
        WidgetAlpha: [0, 'interface'],
        WidgetBeta: [0, 'interface'],
        SharedHelper: [0, 'interface'],
      },
    };
    const store = { fileTable: [typesPath], files: [fileRec] };

    const concise = await querySymbolsFromIndex(
      'WidgetAlpha,WidgetBeta',
      [['render', facade]],
      false,
      false,
      store,
      join(dir, 'package.json'),
      false,
      false,
    );
    expect(concise.ok).toBe(true);
    if (!concise.ok) return;
    const conciseText = formatApiInspectOutput(concise.value);
    expect(conciseText).toContain('export interface WidgetAlpha');
    expect(conciseText).toContain('export interface WidgetBeta');
    expect(conciseText).toContain('readonly alpha: number; // = 1');
    expect(conciseText).toContain('readonly beta: number; // = 2');
    // SharedHelper is emitted once (deduplicated across WidgetAlpha & WidgetBeta).
    expect(conciseText.match(/\binterface SharedHelper\b/g)?.length).toBe(1);
    // WidgetAlpha is queried directly, so it is never duplicated under Related Types.
    expect(conciseText.match(/\binterface WidgetAlpha\b/g)?.length).toBe(1);
    // Deep transitive types (depth >= 2) are skipped in concise batch mode.
    expect(conciseText).not.toContain('interface DeepTransitiveA');
    expect(conciseText).not.toContain('interface DeepTransitiveB');

    // Explicit --expand includes deep transitive types.
    const expanded = await querySymbolsFromIndex(
      'WidgetAlpha,WidgetBeta',
      [['render', facade]],
      false,
      false,
      store,
      join(dir, 'package.json'),
      false,
      true,
    );
    expect(expanded.ok).toBe(true);
    if (!expanded.ok) return;
    const expandedText = formatApiInspectOutput(expanded.value);
    expect(expandedText).toContain('interface DeepTransitiveA');
    expect(expandedText).toContain('interface DeepTransitiveB');
    expect(parseApiFastPathArgs(['api', 'WidgetAlpha,WidgetBeta', '--expand']).options.expand).toBe(
      true,
    );
  });

  it('trims excess related types in large batch output to stay under 10 KB while preserving all queried symbols', () => {
    const bigRelated = Array.from(
      { length: 20 },
      (_, i) =>
        `export interface RelatedType${i} {\n  readonly field${i}: string;\n  readonly pad: "${'x'.repeat(500)}";\n}`,
    );
    const batchPayload = {
      batch: true,
      queryCount: 3,
      results: [
        {
          query: 'Alpha',
          matchCount: 1,
          matches: [
            {
              name: 'Alpha',
              kind: 'const',
              facade: 'render',
              importPath: '@forgeax/engine/render',
              declaration:
                'export declare const Alpha: Component<"Alpha", { readonly a: "f32"; // = 1 }>;',
              relatedTypes: bigRelated.slice(0, 10),
            },
          ],
        },
        {
          query: 'Beta',
          matchCount: 1,
          matches: [
            {
              name: 'Beta',
              kind: 'const',
              facade: 'render',
              importPath: '@forgeax/engine/render',
              declaration:
                'export declare const Beta: Component<"Beta", { readonly b: "f32"; // = 2 }>;',
              relatedTypes: bigRelated.slice(5, 15),
            },
          ],
        },
        {
          query: 'Gamma',
          matchCount: 1,
          matches: [
            {
              name: 'Gamma',
              kind: 'const',
              facade: 'render',
              importPath: '@forgeax/engine/render',
              declaration:
                'export declare const Gamma: Component<"Gamma", { readonly c: "f32"; // = 3 }>;',
              relatedTypes: bigRelated.slice(10, 20),
            },
          ],
        },
      ],
    };

    const concise = formatApiInspectOutput(batchPayload);
    expect(concise.length).toBeLessThan(10_000);
    expect(concise).toContain('export declare const Alpha');
    expect(concise).toContain('export declare const Beta');
    expect(concise).toContain('export declare const Gamma');
    expect(concise).toContain('// = 1');
    expect(concise).toContain('// = 2');
    expect(concise).toContain('// = 3');
    expect(concise).toContain('related types omitted for concise batch output');

    // Even with --expand, batched text output enforces the <= 8,800 byte hard ceiling while
    // keeping all primary symbols that fit and noting omitted related types cleanly.
    const expanded = formatApiInspectOutput({ ...batchPayload, expanded: true });
    expect(Buffer.byteLength(expanded, 'utf8')).toBeLessThanOrEqual(8_800);
    expect(expanded).toContain('export declare const Alpha');
    expect(expanded).toContain('export declare const Beta');
    expect(expanded).toContain('export declare const Gamma');
    expect(expanded).toContain('related types omitted');
  });
});
