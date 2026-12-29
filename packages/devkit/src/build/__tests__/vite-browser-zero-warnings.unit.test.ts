import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { moduleResolve } from 'import-meta-resolve';
import { createLogger, build as viteBuild } from 'vite';
import { afterEach, describe, expect, it } from 'vitest';
import { executionWorkerEntries } from '../execution-workers.js';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('Vite browser client boundary & Rapier WASM URL hygiene', () => {
  it('blocks browser resolution of @forgeax/engine-shader-compiler root while admitting ./program', () => {
    const req = createRequire(import.meta.url);
    const runtimePkg = pathToFileURL(req.resolve('@forgeax/engine-runtime/package.json'));
    const browserConditions = new Set(['browser', 'import', 'default']);

    expect(() =>
      moduleResolve('@forgeax/engine-shader-compiler', runtimePkg, browserConditions),
    ).toThrow(/No "exports" main defined|Package subpath '\.' is not defined/);

    const portableProgram = moduleResolve(
      '@forgeax/engine-shader-compiler/program',
      runtimePkg,
      browserConditions,
    );
    expect(portableProgram.pathname).toMatch(/\/shader-compiler\/dist\/program\.mjs$/);

    const portableNaga = moduleResolve(
      '@forgeax/engine-shader-compiler/naga',
      runtimePkg,
      browserConditions,
    );
    expect(portableNaga.pathname).toMatch(/\/shader-compiler\/dist\/naga\/index\.mjs$/);
  });

  it('produces zero missing rapier_wasm*_bg.wasm URL warnings when bundling Rapier payloads with Vite', async () => {
    const root = await mkdtemp(join(tmpdir(), 'forgeax-rapier-vite-warn-'));
    tempDirs.push(root);
    const pkgDir = join(root, 'pkg');
    await mkdir(pkgDir, { recursive: true });
    await writeFile(join(pkgDir, 'rapier.wasm'), new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
    await writeFile(
      join(pkgDir, 'rapier-simd.wasm'),
      new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]),
    );
    await writeFile(
      join(pkgDir, 'rapier-simd.mjs'),
      'export async function init(i){i===void 0&&(i=new URL("rapier_wasm3d_bg.wasm",import.meta.url));const s=new URL("./rapier-simd.wasm",import.meta.url);return [i,s];}\n',
    );
    await writeFile(
      join(pkgDir, 'rapier.mjs'),
      'export async function init(i){i===void 0&&(i=new URL("rapier_wasm3d_bg.wasm",import.meta.url));const s=new URL("./rapier.wasm",import.meta.url);return [i,s];}\n',
    );
    const entry = join(root, 'entry.mjs');
    await writeFile(
      entry,
      'export const load = () => Promise.all([import("./pkg/rapier-simd.mjs"), import("./pkg/rapier.mjs")]);\n',
    );

    const warnings: string[] = [];
    const baseLogger = createLogger('warn');
    const customLogger = {
      ...baseLogger,
      warn(msg: string) {
        warnings.push(msg);
      },
      warnOnce(msg: string) {
        warnings.push(msg);
      },
    };

    await viteBuild({
      root,
      configFile: false,
      logLevel: 'warn',
      customLogger,
      plugins: [executionWorkerEntries([])],
      build: {
        outDir: join(root, 'dist'),
        emptyOutDir: true,
        lib: { entry, formats: ['es'], fileName: 'entry' },
      },
    });

    expect(warnings).toEqual([]);

    // Also verify shipped physics-rapier2d / physics-rapier3d pkg files if present in workspace
    const packagesRoot = resolve(import.meta.dirname, '../../../..');
    for (const [pkgDirName, files] of [
      ['physics-rapier3d', ['pkg/rapier-simd.mjs', 'pkg/rapier.mjs']],
      ['physics-rapier2d', ['pkg/rapier.mjs']],
    ] as const) {
      const ownerDir = resolve(packagesRoot, pkgDirName);
      for (const rel of files) {
        const content = await readFile(resolve(ownerDir, rel), 'utf8').catch(() => null);
        if (content !== null) {
          expect(content).not.toMatch(/rapier_wasm(?:2d|3d)_bg\.wasm/);
          expect(content).not.toMatch(/AGFzbQ/);
        }
      }
    }
  });
});
