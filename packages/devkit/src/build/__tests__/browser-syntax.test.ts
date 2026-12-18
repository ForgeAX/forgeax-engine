// @perf-budget-skip: verifies the browser production syntax floor and iOS 15 startup cache fallback.
import { cp, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { build } from 'vite';
import { expect, it } from 'vitest';
import { BROWSER_BUILD_TARGET, buildTargetForPlatform } from '../../host/browser-target.js';
import { startupCacheSource } from '../../host/startup-cache-source.js';
import { createViteConfig } from '../../host.js';
import { readProjectFacts } from '../../project.js';

it('lowers ES2022 class static blocks for Safari 15+ browser builds while keeping top-level await', async () => {
  const root = await mkdtemp(resolve(tmpdir(), 'forgeax-browser-syntax-'));
  const repository = resolve(import.meta.dirname, '../../../../..');
  try {
    await cp(resolve(repository, 'templates/empty'), root, {
      recursive: true,
      filter: (path) => !['node_modules', '.forgeax'].includes(basename(path)),
    });
    await symlink(resolve(repository, 'node_modules'), resolve(root, 'node_modules'), 'dir');
    const facts = await readProjectFacts(root);
    if (!facts.ok) throw facts.error;

    const browserConfig = await createViteConfig(facts.value, 'build', './', { target: 'browser' });
    const browserTarget = browserConfig.build?.target;
    expect(browserTarget).toEqual([...BROWSER_BUILD_TARGET]);
    expect(browserTarget).toContain('safari15');
    if (browserTarget === undefined) throw new Error('Expected browser build target');

    expect(buildTargetForPlatform('browser')).toEqual([...BROWSER_BUILD_TARGET]);
    expect(buildTargetForPlatform('native')).toBe('esnext');
    expect(buildTargetForPlatform('player')).toBe('esnext');
    expect(buildTargetForPlatform('wechat')).toBe('chrome70');

    const entry = resolve(root, 'browser-syntax.js');
    await writeFile(
      entry,
      `class CompatBox {
        static value = 0;
        static #bonus = 2;
        static {
          this.value = 40 + this.#bonus;
        }
      }
      export const ready = await Promise.resolve(CompatBox.value);`,
    );

    const result = await build({
      configFile: false,
      logLevel: 'silent',
      build: {
        target: browserTarget,
        write: false,
        rollupOptions: {
          preserveEntrySignatures: 'strict',
          input: entry,
          output: { format: 'es' },
        },
      },
    });
    if (Array.isArray(result) || !('output' in result)) throw new Error('Expected one bundle');
    const chunk = result.output.find((item) => item.type === 'chunk');
    if (chunk?.type !== 'chunk') throw new Error('Expected a JavaScript chunk');

    const staticBlocks: string[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isClassStaticBlockDeclaration(node)) staticBlocks.push(node.getText());
      ts.forEachChild(node, visit);
    };
    visit(ts.createSourceFile('browser-syntax.js', chunk.code, ts.ScriptTarget.Latest, true));
    expect(staticBlocks).toEqual([]);
    expect(chunk.code).toContain('await');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);

it('runs startupCacheSource HTTP refresh without AbortSignal.timeout (Safari 15.x compatibility)', async () => {
  const source = startupCacheSource({
    project: 'safari15-game',
    game: '1.0.0',
    engine: '0.7.1',
    version: 'v2',
  });
  expect(source).not.toContain('AbortSignal.timeout');

  const fetches: string[] = [];
  const storage = new Map<string, string>([
    ['forgeax.startup/safari15-game/https://play.example/', 'v1'],
  ]);
  const makeStorage = () => ({
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  const sandbox: Record<string, unknown> = {
    host: undefined,
    gamePage: true,
    query: new URLSearchParams(),
    location: { href: 'https://play.example/index.html', protocol: 'https:', replace: () => {} },
    document: { baseURI: 'https://play.example/', querySelectorAll: () => [] },
    URL,
    URLSearchParams,
    AbortController,
    AbortSignal: Object.create(AbortSignal, { timeout: { value: undefined } }),
    Promise,
    Error,
    setTimeout,
    clearTimeout,
    encodeURIComponent,
    addEventListener: () => {},
    removeEventListener: () => {},
    localStorage: makeStorage(),
    sessionStorage: makeStorage(),
    fetch: async (url: URL | string) => {
      fetches.push(String(url));
      return { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(0) };
    },
  };
  sandbox.globalThis = sandbox;
  const controller = runInNewContext(source, sandbox) as {
    ready: () => Promise<void>;
    complete: () => void;
  };
  await controller.ready();
  expect(fetches).toEqual(['https://play.example/index.html?forgeax-startup-cache-reset=1']);
  controller.complete();
});
